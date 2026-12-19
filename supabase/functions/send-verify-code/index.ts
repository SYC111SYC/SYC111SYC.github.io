import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";
import nodemailer from "npm:nodemailer";
import bcrypt from "npm:bcryptjs@2.4.3";

const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;
const RESET_CODE_TTL_MS = 5 * 60 * 1000;
const TRANSFER_CODE_TTL_MS = 5 * 60 * 1000;
const TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const GUEST_TRANSFER_TTL_MS = 24 * 60 * 60 * 1000;
const GUEST_TRANSFER_MAX_POINTS = 300000;
const GUEST_TRANSFER_MAX_FOOD = 100000;
const TRANSFER_AGREEMENT_VERSION = "2026-12-10-v1";
const TRANSFER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function validPassword(pw: string): boolean {
  return pw.length >= 6 && pw.length <= 72;
}

function adminEmails(): string[] {
  const raw = Deno.env.get("CATBALL_ADMIN_EMAILS") || "syc0705@outlook.com";
  return raw.split(",")
    .map((item) => normalizeEmail(item))
    .filter((item) => validEmail(item));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function respond(req: Request, body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function getDb() {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("Supabase 环境变量缺失");
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

class AccountBannedError extends Error {
  reason: string;
  constructor(reason: string) {
    super(reason || "账号已被封禁");
    this.name = "AccountBannedError";
    this.reason = reason;
  }
}

async function getBanRecord(db: ReturnType<typeof createClient>, email: string) {
  const { data, error } = await db.from("catball_bans")
    .select("email,reason,banned_at")
    .eq("email", email)
    .maybeSingle();
  if (error) {
    // 迁移 SQL 未执行时不阻断正常登录
    if ((error as { code?: string }).code === "42P01") return null;
    throw error;
  }
  return data;
}

function bannedResponse(req: Request, reason = ""): Response {
  return respond(req, {
    ok: false,
    code: "BANNED",
    msg: reason ? `账号已被封禁：${reason}` : "账号已被封禁，请联系站长",
  }, 403);
}

function authFailure(req: Request, error: unknown, fallback: string): Response {
  if (error instanceof AccountBannedError) return bannedResponse(req, error.reason);
  return respond(req, { ok: false, code: "UNAUTHORIZED", msg: fallback }, 401);
}

async function ensureNotBanned(db: ReturnType<typeof createClient>, email: string) {
  const banned = await getBanRecord(db, email);
  if (banned) throw new AccountBannedError(String(banned.reason || ""));
}

function missingInsiderSchema(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703";
}

async function getInsiderFlag(db: ReturnType<typeof createClient>, email: string): Promise<boolean> {
  const { data, error } = await db.from("catball_profiles")
    .select("is_insider")
    .eq("email", email)
    .maybeSingle();
  if (error) {
    if (missingInsiderSchema(error)) return false;
    throw error;
  }
  return Boolean(data?.is_insider);
}

async function getInsiderPreviewSetting(
  db: ReturnType<typeof createClient>,
): Promise<{ enabled: boolean; setupRequired: boolean }> {
  const { data, error } = await db.from("catball_site_settings")
    .select("value")
    .eq("key", "insider_preview")
    .maybeSingle();
  if (error) {
    if (missingInsiderSchema(error)) return { enabled: false, setupRequired: true };
    throw error;
  }
  const value = data?.value;
  const enabled = Boolean(value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true);
  return { enabled, setupRequired: false };
}

async function getInsiderPreviewEnabled(db: ReturnType<typeof createClient>): Promise<boolean> {
  return (await getInsiderPreviewSetting(db)).enabled;
}

async function getLatestInsiderApplication(db: ReturnType<typeof createClient>, email: string) {
  const { data, error } = await db.from("catball_insider_applications")
    .select("id,email,message,status,created_at,reviewed_at,review_note")
    .eq("email", email)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    if (missingInsiderSchema(error)) return { application: null, setupRequired: true };
    throw error;
  }
  return { application: data, setupRequired: false };
}

async function handleInsiderStatus(req: Request, db: ReturnType<typeof createClient>, email: string) {
  await ensureNotBanned(db, email);
  const isAdmin = adminEmails().includes(email);
  const { data: profile, error: profileError } = await db.from("catball_profiles")
    .select("is_insider,insider_at")
    .eq("email", email)
    .maybeSingle();
  if (profileError && !missingInsiderSchema(profileError)) throw profileError;
  const { application, setupRequired } = await getLatestInsiderApplication(db, email);
  const profileMissing = missingInsiderSchema(profileError);
  const setting = await getInsiderPreviewSetting(db);
  const previewOpen = setting.enabled;
  const isInsider = isAdmin || Boolean(profile?.is_insider);
  return respond(req, {
    ok: true,
    insider: isInsider,
    isAdmin,
    previewEnabled: isAdmin ? true : previewOpen,
    previewOpen,
    canApply: !isInsider && (!application || application.status === "rejected"),
    application: application ? {
      id: application.id,
      status: application.status,
      message: application.message,
      createdAt: application.created_at,
      reviewedAt: application.reviewed_at,
      reviewNote: application.review_note,
    } : null,
    setupRequired: Boolean(setupRequired || profileMissing || setting.setupRequired),
  });
}

async function handleInsiderApply(req: Request, db: ReturnType<typeof createClient>, email: string, body: Record<string, unknown>) {
  await ensureNotBanned(db, email);
  if (adminEmails().includes(email)) {
    return respond(req, { ok: false, msg: "站长账号本身就是 Insider，不需要申请" }, 400);
  }
  if (await getInsiderFlag(db, email)) {
    return respond(req, { ok: false, msg: "你已经是 Insider 了" }, 400);
  }
  const { application: latest, setupRequired } = await getLatestInsiderApplication(db, email);
  if (setupRequired) {
    return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "Insider 功能还在初始化，请先执行最新数据库迁移" }, 500);
  }
  if (latest && latest.status === "pending") {
    return respond(req, { ok: false, msg: "已有一条申请在审核中，请耐心等待" }, 409);
  }
  const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
  if (rawMessage.length > 500) {
    return respond(req, { ok: false, msg: "申请理由最多 500 个字符" }, 400);
  }
  const { data, error } = await db.from("catball_insider_applications").insert({
    email,
    message: rawMessage,
  }).select("id,email,message,status,created_at").single();
  if (error) {
    if (error.code === "23505") {
      return respond(req, { ok: false, msg: "已有一条申请在审核中，请耐心等待" }, 409);
    }
    if (missingInsiderSchema(error)) {
      return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "Insider 功能还在初始化，请先执行最新数据库迁移" }, 500);
    }
    throw error;
  }
  return respond(req, { ok: true, msg: "申请已提交，等待站长审核", application: data });
}

async function handlePreviewAccess(req: Request, db: ReturnType<typeof createClient>, token: unknown) {
  let email = "";
  try {
    email = await authenticate(token);
  } catch {
    return respond(req, {
      ok: true,
      allowed: false,
      loginRequired: true,
      insider: false,
      previewEnabled: false,
      reason: "请先登录猫球小站，再验证 Insider 预览资格。",
    });
  }
  try {
    await ensureNotBanned(db, email);
  } catch {
    return respond(req, {
      ok: true,
      allowed: false,
      loginRequired: false,
      insider: false,
      previewEnabled: false,
      reason: "当前账号已被封禁，无法访问预览空间。",
    });
  }
  const isAdmin = adminEmails().includes(email);
  if (isAdmin) {
    return respond(req, {
      ok: true,
      allowed: true,
      isAdmin: true,
      insider: true,
      previewEnabled: true,
      previewOpen: true,
      reason: "",
    });
  }
  const previewOpen = await getInsiderPreviewEnabled(db);
  const isInsider = await getInsiderFlag(db, email);
  const { application } = await getLatestInsiderApplication(db, email);
  let reason = "";
  if (!previewOpen) reason = "站长暂时关闭了 Insider 预览空间，请稍后再来。";
  else if (!isInsider) {
    reason = application?.status === "pending"
      ? "你的 Insider 申请正在审核中，通过后即可进入。"
      : "当前账号还不是 Insider，可在个人中心提交申请。";
  }
  return respond(req, {
    ok: true,
    allowed: Boolean(previewOpen && isInsider),
    isAdmin: false,
    insider: isInsider,
    previewEnabled: previewOpen,
    previewOpen,
    applicationStatus: application?.status || null,
    reason,
  });
}

const ICLOUD_SMTP_HOST = "smtp.mail.me.com";
const ICLOUD_SMTP_PORT = 587;
const DEFAULT_FROM_NAME = "猫球小站";

type SmtpConfig = {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
};

function extractEmailAddress(value: string): string {
  return (value.match(/<([^>]+)>/)?.[1] || value).trim();
}

function buildFromAddress(rawFrom: string, user: string, host: string): string {
  const raw = rawFrom.trim();
  if (!raw) return `${DEFAULT_FROM_NAME} <${user}>`;
  const address = extractEmailAddress(raw);
  if (!validEmail(address)) throw new Error("SMTP_FROM 不是有效邮箱地址");
  // iCloud 不允许用别人的地址代发，From 必须和登录的 iCloud 邮箱一致
  if (host === ICLOUD_SMTP_HOST && address.toLowerCase() !== user.toLowerCase()) {
    throw new Error("iCloud 的 SMTP_FROM 必须与 SMTP_USER 是同一个邮箱");
  }
  return /<[^>]+>/.test(raw) ? raw : `${DEFAULT_FROM_NAME} <${address}>`;
}

function getSmtpConfig(): SmtpConfig {
  const host = (Deno.env.get("SMTP_HOST") || ICLOUD_SMTP_HOST).trim();
  const rawPort = (Deno.env.get("SMTP_PORT") || String(ICLOUD_SMTP_PORT)).trim();
  const port = Number(rawPort);
  const rawUser = (Deno.env.get("SMTP_USER") || "").trim();
  const pass = (Deno.env.get("SMTP_PASS") || "").trim();
  const rawFrom = (Deno.env.get("SMTP_FROM") || "").trim();

  if (!host || !Number.isInteger(port) || port <= 0 || !rawUser || !pass) {
    throw new Error("SMTP 环境变量缺失：至少需要 SMTP_USER 和 SMTP_PASS");
  }

  const user = extractEmailAddress(rawUser).toLowerCase();
  if (!validEmail(user)) throw new Error("SMTP_USER 必须是纯邮箱地址");

  return {
    host,
    port,
    user,
    pass,
    from: buildFromAddress(rawFrom, user, host),
  };
}

function createSmtpTransport(config: SmtpConfig) {
  const debug = Deno.env.get("SMTP_DEBUG") === "1";
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: config.port === 587,
    auth: {
      user: config.user,
      pass: config.pass,
      // iCloud 的 EHLO 同时支持 LOGIN/PLAIN；固定 LOGIN 更接近 Apple 客户端行为
      ...(config.host === ICLOUD_SMTP_HOST ? { method: "LOGIN" } : {}),
    },
    tls: {
      servername: config.host,
      minVersion: "TLSv1.2",
    },
    connectionTimeout: 20000,
    greetingTimeout: 15000,
    socketTimeout: 45000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: debug,
    debug,
  });
}

function isEmailDeliveryError(error: unknown): boolean {
  const err = error as { code?: string; responseCode?: number; message?: string };
  return (
    err?.code === "EAUTH" ||
    err?.code === "ECONNECTION" ||
    err?.code === "ETIMEDOUT" ||
    err?.code === "ESOCKET" ||
    err?.responseCode === 535 ||
    /535|authentication failed|AUTHENTICATIONFAILED/i.test(String(err?.message || ""))
  );
}

async function getSigningKey(): Promise<CryptoKey> {
  const secret = Deno.env.get("CATBALL_JWT_SECRET") || Deno.env.get("SUPABASE_JWT_SECRET");
  if (!secret || secret.length < 32) throw new Error("JWT_SECRET 配置不足32位");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function signToken(email: string, purpose = "", ttlSeconds?: number): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const configuredTtl = Number(Deno.env.get("CATBALL_JWT_TTL_SECONDS"));
  const fallbackTtl = Number.isSafeInteger(configuredTtl) && configuredTtl >= 300
    ? configuredTtl
    : DEFAULT_TTL_SECONDS;
  const ttl = Number.isSafeInteger(ttlSeconds) && Number(ttlSeconds) >= 300
    ? Number(ttlSeconds)
    : fallbackTtl;
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64UrlEncode(encoder.encode(JSON.stringify({
    sub: email,
    email,
    iat: now,
    exp: now + ttl,
    ...(purpose ? { purpose } : {}),
  })));
  const content = `${header}.${payload}`;
  const signature = await crypto.subtle.sign("HMAC", await getSigningKey(), encoder.encode(content));
  return `${content}.${base64UrlEncode(new Uint8Array(signature))}`;
}

async function readTokenPayload(token: unknown): Promise<Record<string, unknown>> {
  if (typeof token !== "string") throw new Error("UNAUTHORIZED");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("UNAUTHORIZED");
  try {
    const header = JSON.parse(decoder.decode(base64UrlDecode(parts[0])));
    if (header.alg !== "HS256") throw new Error("UNAUTHORIZED");
    const content = `${parts[0]}.${parts[1]}`;
    const valid = await crypto.subtle.verify(
      "HMAC",
      await getSigningKey(),
      base64UrlDecode(parts[2]),
      encoder.encode(content),
    );
    if (!valid) throw new Error("UNAUTHORIZED");
    const payload = JSON.parse(decoder.decode(base64UrlDecode(parts[1])));
    if (!Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now()) {
      throw new Error("UNAUTHORIZED");
    }
    return payload;
  } catch {
    throw new Error("UNAUTHORIZED");
  }
}

async function authenticate(token: unknown): Promise<string> {
  const payload = await readTokenPayload(token);
  // 专用于账号转移的 token 不能当作登录 token 使用
  if (payload.purpose) throw new Error("UNAUTHORIZED");
  const email = normalizeEmail(payload.sub || payload.email);
  if (!validEmail(email)) throw new Error("UNAUTHORIZED");
  await ensureNotBanned(await getDb(), email);
  return email;
}

async function authenticatePurpose(token: unknown, purpose: string): Promise<string> {
  const payload = await readTokenPayload(token);
  if (payload.purpose !== purpose) throw new Error("UNAUTHORIZED");
  const email = normalizeEmail(payload.sub || payload.email);
  if (!validEmail(email)) throw new Error("UNAUTHORIZED");
  await ensureNotBanned(await getDb(), email);
  return email;
}

async function sendLoginEmail(email: string, code: string) {
  const config = getSmtpConfig();
  const transport = createSmtpTransport(config);
  const from = config.from;
  await transport.sendMail({
    from,
    to: email,
    subject: "喵！猫球来信！",
    html: `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.6;">
<p>喵！猫球来信！</p>
<p>你的验证码是【${code}】喵~</p>
<p>欢迎使用猫球小站喵~</p>
<p style="font-size:13px;color:#666;margin-top:20px;">验证码5分钟内有效，若非本人操作，请忽略本邮件。</p>
</div>`,
    text: `喵！猫球来信！
你的验证码是【${code}】喵~
欢迎使用猫球小站喵~
验证码5分钟内有效，若非本人操作，请忽略本邮件。`,
  });
}

async function sendResetEmail(email: string, code: string) {
  const config = getSmtpConfig();
  const transport = createSmtpTransport(config);
  const from = config.from;
  await transport.sendMail({
    from,
    to: email,
    subject: "喵！猫球来信~",
    html: `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.6;">
<p>喵！猫球来信~</p>
<p>你的账户密码重置验证码是【${code}】喵~</p>
<p>下次别再忘掉密码了喵！</p>
<p style="font-size:13px;color:#666;margin-top:20px;">验证码5分钟内有效，若非本人操作，请忽略本邮件。</p>
</div>`,
    text: `喵！猫球来信~
你的账户密码重置验证码是【${code}】喵~
下次别再忘掉密码了喵！
验证码5分钟内有效，若非本人操作，请忽略本邮件。`,
  });
}

// 账号财产转移验证码邮件（毛球来信风格）
async function sendTransferEmail(email: string, code: string) {
  const config = getSmtpConfig();
  const transport = createSmtpTransport(config);
  const from = config.from;
  await transport.sendMail({
    from,
    to: email,
    subject: "喵！猫球财产转移来信！",
    html: `<div style="font-family:system-ui,sans-serif;font-size:16px;line-height:1.6;">
<p>喵！猫球来信！</p>
<p>你正在申请把旧账户的积分、猫粮、装扮和 PVP 物品转移到新账户。</p>
<p>本次转移验证码是【${code}】喵~</p>
<p>本人保证本次转移仅用于资产迁移，不涉及任何刷分、作弊或规避风控的行为；转移成功后旧账户的这些财产会清零。</p>
<p style="font-size:13px;color:#666;margin-top:20px;">验证码5分钟内有效。若非本人操作，请忽略本邮件，旧账户资产不会被转移。</p>
</div>`,
    text: `喵！猫球来信！
你正在申请把旧账户的积分、猫粮、装扮和 PVP 物品转移到新账户。
本次转移验证码是【${code}】喵~
本人保证本次转移仅用于资产迁移，不涉及任何刷分、作弊或规避风控的行为；转移成功后旧账户的这些财产会清零。
验证码5分钟内有效。若非本人操作，请忽略本邮件，旧账户资产不会被转移。`,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${label}必须是非负整数`);
  return Number(value);
}

function sanitizeInventory(value: unknown) {
  if (value === undefined) value = {};
  if (!isPlainObject(value)) throw new Error("装扮库存格式无效");
  const result: Record<string, unknown> = {};
  for (const key of [
    "signUntil",
    "scooterUntil",
    "speedPotionUntil",
    "ingotUntil",
    "glassesUntil",
    "vipUntil",
    "magnifierUntil",
    "luckyUntil",
  ]) {
    const item = value[key] ?? 0;
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 8640000000000000) {
      throw new Error("装扮期限格式无效");
    }
    result[key] = item;
  }
  const equipped = value.equipped ?? "";
  if (typeof equipped !== "string" ||
    !["", "sign", "scooter", "ingot", "glasses", "magnifier", "lucky"].includes(equipped)) {
    throw new Error("已装备装扮格式无效");
  }
  result.equipped = equipped;
  result.luckyPermanent = value.luckyPermanent === true;
  const professions = value.pvpProfessions ?? [];
  if (!Array.isArray(professions) || professions.length > 64 ||
    professions.some((id) => typeof id !== "string" || !/^[a-z0-9_-]{1,40}$/i.test(id))) {
    throw new Error("PVP 职业数据格式无效");
  }
  result.pvpProfessions = [...new Set(professions)];
  const bag = value.pvpBag ?? [];
  if (!Array.isArray(bag) || bag.length > 8) throw new Error("PVP 背包格式无效");
  result.pvpBag = bag.map((item) => {
    if (!isPlainObject(item) || typeof item.id !== "string" || item.id.length < 1 || item.id.length > 80 ||
      typeof item.type !== "string" || !/^[a-z0-9_-]{1,40}$/i.test(item.type)) {
      throw new Error("PVP 背包物品格式无效");
    }
    const clean: Record<string, unknown> = { id: item.id, type: item.type };
    if (item.hp !== undefined) {
      if (typeof item.hp !== "number" || !Number.isFinite(item.hp) || item.hp < 0 || item.hp > 1000000) {
        throw new Error("PVP 宠物生命值格式无效");
      }
      clean.hp = item.hp;
    }
    return clean;
  });
  return result;
}

function sanitizeState(value: unknown) {
  if (!isPlainObject(value) || JSON.stringify(value).length > 100000) throw new Error("云存档格式或大小无效");
  const petName = value.petName === undefined ? "猫球" : value.petName;
  if (typeof petName !== "string") throw new Error("猫球名字格式无效");
  return {
    petName: petName.trim().slice(0, 16) || "猫球",
    food: nonNegativeInteger(value.food ?? 0, "猫粮"),
    points: nonNegativeInteger(value.points ?? 0, "积分"),
    inventory: sanitizeInventory(value.inventory),
  };
}

const PROFILE_SELECT = "email,pet_name,food,points,inventory,revision,updated_at,nickname";
const PREVIEW_SELECT = "email,pet_name,food,points,preview_points,preview_food,preview_inventory,preview_revision,preview_updated_at";

function rowState(row: Record<string, unknown>) {
  return {
    petName: row.pet_name,
    food: Number(row.food),
    points: Number(row.points),
    inventory: row.inventory,
  };
}

function rowPreviewState(row: Record<string, unknown>) {
  return {
    petName: row.pet_name,
    food: Number(row.preview_food),
    points: Number(row.preview_points),
    inventory: row.preview_inventory || {},
  };
}

async function loadProfile(email: string) {
  const db = await getDb();
  const { data, error } = await db.from("catball_profiles").select(PROFILE_SELECT).eq("email", email).maybeSingle();
  if (error) throw error;
  return data;
}

async function loadPreviewProfile(email: string) {
  const db = await getDb();
  const { data, error } = await db.from("catball_profiles").select(PREVIEW_SELECT).eq("email", email).maybeSingle();
  if (error) throw error;
  return data;
}

function missingPreviewSchema(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703" || code === "42883" || code === "PGRST202";
}

function previewSetupRequired(req: Request) {
  return respond(req, {
    ok: false,
    code: "SETUP_REQUIRED",
    msg: "预览积分和大抽奖还在初始化，请先执行 20261219_preview_isolated_lottery.sql",
  }, 500);
}

function conflict(req: Request, profile: Record<string, unknown> | null) {
  return respond(req, {
    ok: false,
    code: "REVISION_CONFLICT",
    msg: "其他设备已更新存档，请使用最新云端数据",
    state: profile ? rowState(profile) : null,
    revision: profile ? Number(profile.revision) : 0,
  });
}

async function loadPreviewActivity(db: ReturnType<typeof createClient>, email: string) {
  const { data, error } = await db.from("catball_preview_economy_activity")
    .select("feed_date,post_food_date,checkin_date,checkin_streak,sold_date,sold_count")
    .eq("email", email)
    .maybeSingle();
  if (error) throw error;
  return {
    feedDate: data?.feed_date || null,
    postFoodDate: data?.post_food_date || null,
    checkinDate: data?.checkin_date || null,
    checkinStreak: Number(data?.checkin_streak || 0),
    soldDate: data?.sold_date || null,
    soldCount: Number(data?.sold_count || 0),
  };
}

async function handlePreviewLoad(req: Request, email: string) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);
  const { data, error } = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond(req, { ok: false, msg: String(row?.msg || "预览存档读取失败") }, 500);
  }
  let activity: Record<string, unknown>;
  try {
    activity = await loadPreviewActivity(db, email);
  } catch (activityError) {
    if (missingPreviewSchema(activityError)) return previewSetupRequired(req);
    throw activityError;
  }
  return respond(req, {
    ok: true,
    msg: String(row.msg || "预览存档已读取"),
    state: row.state,
    revision: Number(row.revision || 0),
    activity,
    email,
  });
}

async function handlePreviewSync(req: Request, email: string) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);
  let current: Awaited<ReturnType<typeof loadPreviewProfile>>;
  try {
    current = await loadPreviewProfile(email);
  } catch (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  if (!current) {
    return respond(req, {
      ok: false,
      code: "SETUP_REQUIRED",
      msg: "账号存档不存在，请先登录主站并同步一次",
    }, 409);
  }
  return respond(req, {
    ok: false,
    code: "SERVER_AUTHORITATIVE",
    msg: "预览经济数据只能通过服务端经济操作更新",
    state: rowPreviewState(current),
    revision: Number(current.preview_revision || 0),
  }, 409);
}

async function handlePreviewEconomyAction(
  req: Request,
  email: string,
  body: Record<string, unknown>,
) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);

  const action = typeof body.action === "string" ? body.action : "";
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  const payload = body.payload === undefined ? {} : body.payload;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    return respond(req, { ok: false, msg: "预览经济请求编号无效" }, 400);
  }
  if (!isPlainObject(payload)) {
    return respond(req, { ok: false, msg: "预览经济操作参数无效" }, 400);
  }
  if (JSON.stringify(payload).length > 1000) {
    return respond(req, { ok: false, msg: "预览经济操作参数过大" }, 400);
  }
  const allowedActions = new Set([
    "shop-buy",
    "shop-draw",
    "sell-food",
    "equip",
    "feed",
    "post-food",
    "daily-checkin",
  ]);
  if (!allowedActions.has(action)) {
    return respond(req, { ok: false, msg: "不支持的预览经济操作" }, 400);
  }

  const { data, error } = await db.rpc("catball_preview_economy_action", {
    p_email: email,
    p_action: action,
    p_payload: payload,
    p_request_id: requestId,
  }).single();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  const row = data as Record<string, unknown> | null;
  if (!row) return respond(req, { ok: false, msg: "预览经济操作没有返回结果" }, 500);
  let activity: Record<string, unknown>;
  try {
    activity = await loadPreviewActivity(db, email);
  } catch (activityError) {
    if (missingPreviewSchema(activityError)) return previewSetupRequired(req);
    throw activityError;
  }
  return respond(req, {
    ok: row.ok === true,
    msg: String(row.msg || ""),
    state: row.state || null,
    revision: Number(row.revision || 0),
    result: isPlainObject(row.result) ? row.result : {},
    activity,
  }, row.ok === true ? 200 : 409);
}

async function canUsePreview(db: ReturnType<typeof createClient>, email: string) {
  if (adminEmails().includes(email)) return { ok: true, msg: "" };
  const enabled = await getInsiderPreviewEnabled(db);
  if (!enabled) return { ok: false, msg: "站长暂时关闭了 Insider 预览空间" };
  if (!await getInsiderFlag(db, email)) return { ok: false, msg: "当前账号还不是 Insider" };
  return { ok: true, msg: "" };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function beijingParts(ms: number) {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function previewActiveRound(now = Date.now()) {
  const testStartAt = Date.parse("2026-12-19T10:00:00+08:00");
  const testDrawAt = Date.parse("2026-12-19T11:45:00+08:00");
  if (now < testDrawAt) {
    return {
      id: "test-2026-12-19",
      kind: "test",
      year: 2026,
      month: 12,
      label: "测试场",
      title: "12月测试大抽奖",
      startAt: testStartAt,
      drawAt: testDrawAt,
    };
  }

  const p = beijingParts(now);
  const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  const monthText = pad2(p.month);
  const baseStart = Date.parse(`${p.year}-${monthText}-01T00:00:00+08:00`);
  const startAt = p.year === 2026 && p.month === 12
    ? Math.max(baseStart, testDrawAt)
    : baseStart;
  const drawAt = Date.parse(`${p.year}-${monthText}-${pad2(lastDay)}T19:00:00+08:00`);
  return {
    id: `monthly-${p.year}-${monthText}`,
    kind: "monthly",
    year: p.year,
    month: p.month,
    label: `${p.month}月场`,
    title: `${p.month}月大抽奖`,
    startAt,
    drawAt,
  };
}

function previewWinningNumber(): string {
  const digits: string[] = [];
  const byte = new Uint8Array(1);
  for (let i = 0; i < 3; i += 1) {
    do {
      crypto.getRandomValues(byte);
    } while (byte[0] >= 252);
    digits.push(String(byte[0] % 6));
  }
  return digits.join("");
}

function roundPayload(round: ReturnType<typeof previewActiveRound>) {
  return {
    id: round.id,
    kind: round.kind,
    year: round.year,
    month: round.month,
    label: round.label,
    title: round.title,
    startAt: round.startAt,
    drawAt: round.drawAt,
  };
}

async function ensurePreviewRound(db: ReturnType<typeof createClient>, round: ReturnType<typeof previewActiveRound>) {
  const { error } = await db.from("catball_lottery_rounds").upsert({
    scope: "preview",
    round_id: round.id,
    start_at: new Date(round.startAt).toISOString(),
    draw_at: new Date(round.drawAt).toISOString(),
    winning: previewWinningNumber(),
  }, { onConflict: "scope,round_id", ignoreDuplicates: true });
  if (error) throw error;
  const { error: scheduleError } = await db.from("catball_lottery_rounds")
    .update({
      start_at: new Date(round.startAt).toISOString(),
      draw_at: new Date(round.drawAt).toISOString(),
    })
    .eq("scope", "preview")
    .eq("round_id", round.id);
  if (scheduleError) throw scheduleError;
  const { data, error: readError } = await db.from("catball_lottery_rounds")
    .select("winning")
    .eq("scope", "preview")
    .eq("round_id", round.id)
    .single();
  if (readError) throw readError;
  return { ...round, winning: String(data.winning) };
}

function ticketPayload(ticket: Record<string, unknown>) {
  return {
    id: String(ticket.id || ""),
    number: String(ticket.number || ""),
    at: Date.parse(String(ticket.created_at || "")),
    tier: ticket.tier || null,
    matched: ticket.matched === null || ticket.matched === undefined ? null : Number(ticket.matched),
    reward: ticket.reward === null || ticket.reward === undefined ? null : Number(ticket.reward),
    settled: Boolean(ticket.settled_at),
  };
}

async function settleDuePreviewRounds(db: ReturnType<typeof createClient>, email: string) {
  const { data: tickets, error } = await db.from("catball_lottery_tickets")
    .select("round_id")
    .eq("scope", "preview")
    .eq("email", email)
    .is("settled_at", null);
  if (error) throw error;
  const roundIds = [...new Set((tickets || []).map((ticket) => String(ticket.round_id || "")).filter(Boolean))];
  for (const roundId of roundIds) {
    const { data: round, error: roundError } = await db.from("catball_lottery_rounds")
      .select("draw_at")
      .eq("scope", "preview")
      .eq("round_id", roundId)
      .maybeSingle();
    if (roundError) throw roundError;
    if (!round || Date.now() < Date.parse(String(round.draw_at || ""))) continue;
    const { error: settleError } = await db.rpc("catball_preview_lottery_settle", {
      p_email: email,
      p_round_id: roundId,
    });
    if (settleError) throw settleError;
  }
}

async function handlePreviewLotteryState(req: Request, email: string) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);
  const init = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (init.error) {
    if (missingPreviewSchema(init.error)) return previewSetupRequired(req);
    throw init.error;
  }
  if (!init.data || init.data.ok !== true) {
    return respond(req, { ok: false, msg: String(init.data?.msg || "预览存档初始化失败") }, 500);
  }
  const round = await ensurePreviewRound(db, previewActiveRound());
  await settleDuePreviewRounds(db, email);
  const { data: settle, error: settleError } = await db.rpc("catball_preview_lottery_settle", {
    p_email: email,
    p_round_id: round.id,
  }).single();
  if (settleError) {
    if (missingPreviewSchema(settleError)) return previewSetupRequired(req);
    throw settleError;
  }
  const settleRow = settle as Record<string, unknown>;
  const { data: tickets, error: ticketError } = await db.from("catball_lottery_tickets")
    .select("id,number,created_at,tier,matched,reward,settled_at")
    .eq("scope", "preview")
    .eq("email", email)
    .eq("round_id", round.id)
    .order("created_at", { ascending: true });
  if (ticketError) throw ticketError;
  const now = Date.now();
  const closed = now >= round.drawAt;
  const ticketRows = (tickets || []).map((ticket) => ticketPayload(ticket as Record<string, unknown>));
  const results = ticketRows
    .filter((ticket) => ticket.settled && ticket.tier)
    .map((ticket) => ({
      ticketId: ticket.id,
      number: ticket.number,
      matched: ticket.matched,
      tier: ticket.tier,
      label: ticket.tier === "special" ? "特等奖"
        : ticket.tier === "first" ? "一等奖"
          : ticket.tier === "second" ? "二等奖"
            : ticket.tier === "third" ? "三等奖" : "参与奖",
      reward: ticket.reward,
    }));
  return respond(req, {
    ok: true,
    round: roundPayload(round),
    winning: closed ? round.winning : "",
    tickets: ticketRows,
    results,
    state: settleRow.state,
    revision: Number(settleRow.revision || 0),
    points: settleRow.state && typeof settleRow.state === "object"
      ? Number((settleRow.state as Record<string, unknown>).points || 0)
      : 0,
    settledCount: Number(settleRow.settled_count || 0),
    totalReward: Number(settleRow.total_reward || 0),
    serverNow: now,
  });
}

async function handlePreviewLotteryBuy(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);
  const number = typeof body.number === "string" ? body.number.trim() : "";
  if (!/^[0-5]{3}$/.test(number)) {
    return respond(req, { ok: false, msg: "号码必须是三位 0~5 的数字" }, 400);
  }
  const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    return respond(req, { ok: false, msg: "抽奖请求编号无效，请刷新后重试" }, 400);
  }
  const init = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (init.error) {
    if (missingPreviewSchema(init.error)) return previewSetupRequired(req);
    throw init.error;
  }
  if (!init.data || init.data.ok !== true) {
    return respond(req, { ok: false, msg: String(init.data?.msg || "预览存档初始化失败") }, 500);
  }
  const round = await ensurePreviewRound(db, previewActiveRound());
  if (Date.now() < round.startAt) return respond(req, { ok: false, msg: "本期抽奖尚未开始" }, 409);
  if (Date.now() >= round.drawAt) return respond(req, { ok: false, msg: "本期已经截止，不能再投注" }, 409);
  const { data, error } = await db.rpc("catball_preview_lottery_buy", {
    p_email: email,
    p_round_id: round.id,
    p_number: number,
    p_request_id: requestId,
  }).single();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  const row = data as Record<string, unknown>;
  if (!row || row.ok !== true) {
    return respond(req, {
      ok: false,
      msg: String(row?.msg || "投注失败"),
      state: row?.state || null,
      revision: Number(row?.revision || 0),
    }, 409);
  }
  return respond(req, {
    ok: true,
    msg: String(row.msg || "投注成功"),
    ticketId: row.ticket_id,
    round: roundPayload(round),
    state: row.state,
    revision: Number(row.revision || 0),
  });
}

async function handlePreviewLotterySettle(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const access = await canUsePreview(db, email);
  if (!access.ok) return respond(req, { ok: false, msg: access.msg }, 403);
  const roundId = typeof body.roundId === "string" ? body.roundId.trim() : "";
  if (!/^(?:monthly-\d{4}-(0[1-9]|1[0-2])|test-\d{4}-\d{2}-\d{2})$/.test(roundId)) {
    return respond(req, { ok: false, msg: "抽奖期次无效" }, 400);
  }
  const init = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (init.error) {
    if (missingPreviewSchema(init.error)) return previewSetupRequired(req);
    throw init.error;
  }
  if (!init.data || init.data.ok !== true) {
    return respond(req, { ok: false, msg: String(init.data?.msg || "预览存档初始化失败") }, 409);
  }
  const { data, error } = await db.rpc("catball_preview_lottery_settle", {
    p_email: email,
    p_round_id: roundId,
  }).single();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond(req, { ok: false, msg: String(row?.msg || "预览抽奖结算失败") }, 409);
  }
  return respond(req, {
    ok: true,
    msg: String(row.msg || "预览抽奖结算完成"),
    state: row.state,
    revision: Number(row.revision || 0),
    settledCount: Number(row.settled_count || 0),
    totalReward: Number(row.total_reward || 0),
  });
}

async function handleSync(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const baseRevision = nonNegativeInteger(body.baseRevision ?? 0, "存档版本");
  const state = sanitizeState(body.state);
  const current = await loadProfile(email);
  if ((current && Number(current.revision) !== baseRevision) || (!current && baseRevision !== 0)) {
    return conflict(req, current);
  }
  const values = {
    pet_name: state.petName,
    food: state.food,
    points: state.points,
    inventory: state.inventory,
    updated_at: new Date().toISOString(),
  };
  if (current) {
    const { data, error } = await db.from("catball_profiles").update({
      ...values,
      revision: baseRevision + 1,
    }).eq("email", email).eq("revision", baseRevision).select(PROFILE_SELECT).maybeSingle();
    if (error) throw error;
    if (!data) return conflict(req, await loadProfile(email));
    return respond(req, { ok: true, msg: "存档已同步", state: rowState(data), revision: Number(data.revision) });
  }
  const { data, error } = await db.from("catball_profiles").insert({
    email,
    ...values,
    revision: 1,
  }).select(PROFILE_SELECT).single();
  if (error) {
    if (error.code === "23505") return conflict(req, await loadProfile(email));
    throw error;
  }
  return respond(req, { ok: true, msg: "存档已同步", state: rowState(data), revision: Number(data.revision) });
}

async function handleRedeem(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const requestId = typeof body.requestId === "string" ? body.requestId : "";
  if (!/^[A-Z0-9_-]{1,64}$/.test(code)) return respond(req, { ok: false, msg: "礼品码格式无效" });
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(requestId)) return respond(req, { ok: false, msg: "请求标识无效" });
  const { data, error } = await db.rpc("catball_redeem", {
    p_email: email,
    p_code: code,
    p_request_id: requestId,
  }).single();
  if (error) throw error;
  return respond(req, {
    ok: Boolean(data.ok),
    msg: data.msg,
    state: data.state,
    revision: Number(data.revision || 0),
    points: Number(data.awarded || 0),
  });
}

function makeTransferCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = Array.from(
    bytes,
    (byte) => TRANSFER_CODE_ALPHABET[byte % TRANSFER_CODE_ALPHABET.length],
  ).join("");
  return `TR-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

async function handleTransferCreate(req: Request, fromEmail: string, body: Record<string, unknown>) {
  const db = await getDb();
  const toEmail = normalizeEmail(body.toEmail);
  const agreementVersion = typeof body.agreementVersion === "string" ? body.agreementVersion : "";
  const agreed = body.agreed === true;
  if (!validEmail(toEmail)) return respond(req, { ok: false, msg: "新账户邮箱格式不正确" });
  if (fromEmail === toEmail) return respond(req, { ok: false, msg: "不能把账户转移给自己" });
  if (!agreed || agreementVersion !== TRANSFER_AGREEMENT_VERSION) {
    return respond(req, { ok: false, msg: "请先阅读并签署账号财产转移同意书" });
  }
  const fromProfile = await loadProfile(fromEmail);
  if (!fromProfile) return respond(req, { ok: false, msg: "旧账户没有云端存档，无法转移" });
  const toProfile = await loadProfile(toEmail);
  if (!toProfile) {
    return respond(req, { ok: false, msg: "新账户还没有云端存档，请先在新设备登录并完成一次同步" });
  }

  await db.from("catball_transfers").update({ status: "cancelled" })
    .eq("from_email", fromEmail).eq("status", "pending");

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const code = makeTransferCode();
    const acceptedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + TRANSFER_TTL_MS).toISOString();
    const { data, error } = await db.from("catball_transfers").insert({
      code,
      from_email: fromEmail,
      to_email: toEmail,
      agreement_version: agreementVersion,
      agreement_accepted_at: acceptedAt,
      expires_at: expiresAt,
    }).select("code,expires_at").single();
    if (!error) {
      return respond(req, {
        ok: true,
        msg: "转移码已生成，请在新设备登录新账户后领取",
        code: data.code,
        expiresAt: data.expires_at,
        fromEmail,
        toEmail,
        agreementVersion,
        fromPoints: Number(fromProfile.points || 0),
        fromFood: Number(fromProfile.food || 0),
      });
    }
    if (error.code !== "23505") throw error;
  }
  return respond(req, { ok: false, msg: "转移码生成失败，请稍后重试" });
}

async function handleTransferClaim(req: Request, targetEmail: string, body: Record<string, unknown>) {
  const db = await getDb();
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const agreementVersion = typeof body.agreementVersion === "string" ? body.agreementVersion : "";
  if (!/^TR-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) {
    return respond(req, { ok: false, msg: "转移码格式不正确" });
  }
  if (body.agreed !== true || agreementVersion !== TRANSFER_AGREEMENT_VERSION) {
    return respond(req, { ok: false, msg: "请先阅读并签署账号财产转移同意书" });
  }
  const { data, error } = await db.rpc("catball_transfer_claim", {
    p_code: code,
    p_target_email: targetEmail,
    p_agreement_version: agreementVersion,
    p_agreement_accepted_at: new Date().toISOString(),
  }).single();
  if (error) throw error;
  return respond(req, {
    ok: Boolean(data.ok),
    msg: data.msg,
    state: data.state,
    revision: Number(data.revision || 0),
    transferredPoints: Number(data.transferred_points || 0),
    transferredFood: Number(data.transferred_food || 0),
  });
}

async function handleGuestTransferCreate(req: Request, body: Record<string, unknown>) {
  const db = await getDb();
  const toEmail = normalizeEmail(body.toEmail);
  const agreementVersion = typeof body.agreementVersion === "string" ? body.agreementVersion : "";
  const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
  if (!validEmail(toEmail)) return respond(req, { ok: false, msg: "目标账户邮箱格式不正确" });
  if (body.agreed !== true || agreementVersion !== TRANSFER_AGREEMENT_VERSION) {
    return respond(req, { ok: false, msg: "请先阅读并同意本机资产转移条款" });
  }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(deviceId)) {
    return respond(req, { ok: false, msg: "设备标识无效" });
  }
  const state = sanitizeState(body.state);
  if (state.points > GUEST_TRANSFER_MAX_POINTS || state.food > GUEST_TRANSFER_MAX_FOOD) {
    return respond(req, { ok: false, msg: "本机资产数量超出单次转移上限，请减少后重试" });
  }
  const targetProfile = await loadProfile(toEmail);
  if (!targetProfile) {
    return respond(req, { ok: false, msg: "目标账户还没有云端存档，请先登录并同步一次" });
  }

  // 同一设备只保留一个待领取的转移码
  await db.from("catball_guest_transfers").update({ status: "cancelled" })
    .eq("device_id", deviceId).eq("status", "pending");
  // 一台设备只允许完成一次本机资产转移，避免同一份本机数据反复转入
  const { data: completed, error: completedError } = await db.from("catball_guest_transfers")
    .select("id").eq("device_id", deviceId).eq("status", "completed").limit(1);
  if (completedError) throw completedError;
  if (completed && completed.length) {
    return respond(req, { ok: false, msg: "这台设备已经完成过一次本机资产转移，不能重复转入" });
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const chars = Array.from(
      bytes,
      (byte) => TRANSFER_CODE_ALPHABET[byte % TRANSFER_CODE_ALPHABET.length],
    ).join("");
    const code = `GT-${chars.slice(0, 4)}-${chars.slice(4)}`;
    const acceptedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + GUEST_TRANSFER_TTL_MS).toISOString();
    const { data, error } = await db.from("catball_guest_transfers").insert({
      code,
      to_email: toEmail,
      device_id: deviceId,
      state,
      agreement_version: agreementVersion,
      agreement_accepted_at: acceptedAt,
      expires_at: expiresAt,
    }).select("code,expires_at").single();
    if (!error) {
      return respond(req, {
        ok: true,
        msg: "本机资产转移码已生成，请在目标账户登录的设备上领取",
        code: data.code,
        expiresAt: data.expires_at,
        toEmail,
        points: state.points,
        food: state.food,
      });
    }
    if (error.code !== "23505") throw error;
  }
  return respond(req, { ok: false, msg: "本机资产转移码生成失败，请稍后重试" });
}

async function handleGuestTransferClaim(req: Request, targetEmail: string, body: Record<string, unknown>) {
  const db = await getDb();
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const agreementVersion = typeof body.agreementVersion === "string" ? body.agreementVersion : "";
  if (!/^GT-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) {
    return respond(req, { ok: false, msg: "本机资产转移码格式不正确" });
  }
  if (body.agreed !== true || agreementVersion !== TRANSFER_AGREEMENT_VERSION) {
    return respond(req, { ok: false, msg: "请先阅读并同意接收条款" });
  }
  const { data, error } = await db.rpc("catball_guest_transfer_claim", {
    p_code: code,
    p_target_email: targetEmail,
    p_agreement_version: agreementVersion,
    p_agreement_accepted_at: new Date().toISOString(),
  }).single();
  if (error) throw error;
  return respond(req, {
    ok: Boolean(data.ok),
    msg: data.msg,
    state: data.state,
    revision: Number(data.revision || 0),
    transferredPoints: Number(data.transferred_points || 0),
    transferredFood: Number(data.transferred_food || 0),
  });
}

async function handleGuestTransferStatus(req: Request, body: Record<string, unknown>) {
  const db = await getDb();
  const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
  const deviceId = typeof body.deviceId === "string" ? body.deviceId : "";
  if (!/^GT-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(code)) {
    return respond(req, { ok: false, msg: "本机资产转移码格式不正确" });
  }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(deviceId)) {
    return respond(req, { ok: false, msg: "设备标识无效" });
  }
  const { data, error } = await db.from("catball_guest_transfers")
    .select("status,expires_at,transferred_points,transferred_food")
    .eq("code", code).eq("device_id", deviceId).maybeSingle();
  if (error) throw error;
  if (!data) return respond(req, { ok: false, msg: "转移码不存在或不属于这台设备" });
  return respond(req, {
    ok: true,
    status: data.status,
    expiresAt: data.expires_at,
    points: Number(data.transferred_points || 0),
    food: Number(data.transferred_food || 0),
  });
}

async function handleTransferHistory(req: Request, email: string) {
  if (!adminEmails().includes(email)) {
    return respond(req, { ok: false, code: "FORBIDDEN", msg: "只有站长账户可以查看转移记录" }, 403);
  }
  const db = await getDb();
  const [{ data: accountRows, error: accountError }, { data: guestRows, error: guestError }] =
    await Promise.all([
      db.from("catball_transfers")
        .select("code,from_email,to_email,status,transferred_points,transferred_food,created_at,completed_at,expires_at")
        .order("created_at", { ascending: false }).limit(50),
      db.from("catball_guest_transfers")
        .select("code,to_email,device_id,status,transferred_points,transferred_food,created_at,completed_at,expires_at")
        .order("created_at", { ascending: false }).limit(50),
    ]);
  if (accountError) throw accountError;
  if (guestError) throw guestError;

  const records = [
    ...(accountRows || []).map((row: Record<string, unknown>) => ({
      type: "account",
      code: row.code,
      from: row.from_email,
      to: row.to_email,
      status: row.status,
      points: Number(row.transferred_points || 0),
      food: Number(row.transferred_food || 0),
      createdAt: row.created_at,
      completedAt: row.completed_at,
      expiresAt: row.expires_at,
    })),
    ...(guestRows || []).map((row: Record<string, unknown>) => ({
      type: "guest",
      code: row.code,
      from: "本机设备",
      to: row.to_email,
      deviceId: row.device_id,
      status: row.status,
      points: Number(row.transferred_points || 0),
      food: Number(row.transferred_food || 0),
      createdAt: row.created_at,
      completedAt: row.completed_at,
      expiresAt: row.expires_at,
    })),
  ].sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""))).slice(0, 50);

  return respond(req, { ok: true, records });
}

export default {
  fetch: async (req: Request) => {
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }
    if (req.method !== "POST") return respond(req, { ok: false, msg: "仅支持 POST 请求" }, 405);
    try {
      const body = await req.json() as Record<string, unknown>;
      const type = body.type;
      const db = await getDb();

      if (type === "send") {
        const email = normalizeEmail(body.email);
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        console.log(`[send] email=${email}`);
        const { error } = await db.from("verify_code").upsert(
          { email, code, expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString() },
          { onConflict: "email" }
        );
        if (error) throw error;
        await sendLoginEmail(email, code);
        return respond(req, { ok: true, msg: "验证码已发送，请查收（垃圾箱也看一下）" });
      }
      if (type === "verify") {
        const email = normalizeEmail(body.email);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!validEmail(email) || !/^\d{6}$/.test(code)) {
          return respond(req, { ok: false, msg: "邮箱或验证码格式不正确" });
        }
        console.log(`[verify] email=${email}`);
        const { data, error } = await db.from("verify_code")
          .select("code,expires_at")
          .eq("email", email)
          .maybeSingle();
        if (error) throw error;
        if (!data || !data.expires_at || new Date(data.expires_at).getTime() <= Date.now()) {
          return respond(req, { ok: false, msg: "验证码不存在或已过期" });
        }
        if (String(data.code) !== code) return respond(req, { ok: false, msg: "验证码错误" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        await db.from("verify_code").delete().eq("email", email);
        const insider = await getInsiderFlag(db, email);
        return respond(req, { ok: true, msg: "✅ 验证成功", token: await signToken(email), email, insider });
      }
      if (type === "register") {
        const email = normalizeEmail(body.email);
        const password = typeof body.password === "string" ? body.password : "";
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        if (!validPassword(password)) return respond(req, { ok: false, msg: "密码长度6~72位" });
        const hash = await bcrypt.hash(password, 10);
        const { error } = await db.from("user_passwords").insert({ email, password_hash: hash });
        if (error) {
          if (error.code === "23505") return respond(req, { ok: false, msg: "该邮箱已注册" });
          throw error;
        }
        return respond(req, { ok: true, msg: "注册成功，可以登录啦" });
      }
      if (type === "login-password") {
        const email = normalizeEmail(body.email);
        const password = typeof body.password === "string" ? body.password : "";
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        const { data, error } = await db.from("user_passwords").select("password_hash").eq("email", email).maybeSingle();
        if (error) throw error;
        if (!data) return respond(req, { ok: false, msg: "该邮箱尚未注册" });
        const ok = await bcrypt.compare(password, data.password_hash);
        if (!ok) return respond(req, { ok: false, msg: "密码错误" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        const insider = await getInsiderFlag(db, email);
        return respond(req, { ok: true, msg: "登录成功", token: await signToken(email), email, insider });
      }
      if (type === "send-reset-code") {
        const email = normalizeEmail(body.email);
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        const { data: user } = await db.from("user_passwords").select("email").eq("email", email).maybeSingle();
        if (!user) return respond(req, { ok: false, msg: "该邮箱未注册" });
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        const { error } = await db.from("password_reset").upsert(
          { email, code, expires_at: new Date(Date.now() + RESET_CODE_TTL_MS).toISOString() },
          { onConflict: "email" }
        );
        if (error) throw error;
        await sendResetEmail(email, code);
        return respond(req, { ok: true, msg: "重置验证码已发送，请查收" });
      }
      if (type === "reset-password") {
        const email = normalizeEmail(body.email);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        const newPw = typeof body.newPassword === "string" ? body.newPassword : "";
        if (!validEmail(email) || !/^\d{6}$/.test(code)) return respond(req, { ok: false, msg: "邮箱或验证码格式错误" });
        if (!validPassword(newPw)) return respond(req, { ok: false, msg: "新密码长度6~72位" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        const { data, error } = await db.from("password_reset").select("code,expires_at").eq("email", email).maybeSingle();
        if (error) throw error;
        if (!data || new Date(data.expires_at).getTime() <= Date.now()) return respond(req, { ok: false, msg: "重置码不存在或已过期" });
        if (String(data.code) !== code) return respond(req, { ok: false, msg: "重置验证码错误" });
        const hash = await bcrypt.hash(newPw,10);
        const { error: updateErr } = await db.from("user_passwords").update({ password_hash: hash }).eq("email", email);
        if (updateErr) throw updateErr;
        await db.from("password_reset").delete().eq("email", email);
        return respond(req, { ok: true, msg: "密码重置成功，请使用新密码登录" });
      }
      if (type === "insider-status" || type === "insider-apply") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "请先登录后再操作 Insider 资格");
        }
        if (type === "insider-status") return await handleInsiderStatus(req, db, email);
        return await handleInsiderApply(req, db, email, body);
      }
      if (type === "preview-access") {
        return await handlePreviewAccess(req, db, body.token);
      }
      if (type === "get-nickname" || type === "set-nickname") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        if (type === "get-nickname") {
          const { data, error } = await db.from("catball_profiles").select("nickname").eq("email", email).maybeSingle();
          if (error) throw error;
          return respond(req, { ok: true, nickname: data?.nickname || "" });
        }
        const nickname = typeof body.nickname === "string" ? body.nickname.trim() : "";
        if (!nickname || Array.from(nickname).length > 16) {
          return respond(req, { ok: false, msg: "昵称需为 1~16 个字符" });
        }
        const { data, error } = await db.from("catball_profiles").update({ nickname })
          .eq("email", email).select("nickname").maybeSingle();
        if (error) throw error;
        if (!data) return respond(req, { ok: false, msg: "云端存档尚未建立，请刷新后重试" });
        return respond(req, { ok: true, msg: "昵称已保存", nickname: data.nickname });
      }
      if (type === "transfer-send-code") {
        const email = normalizeEmail(body.email);
        if (!validEmail(email)) return respond(req, { ok: false, msg: "旧账户邮箱格式不正确" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        if (!await loadProfile(email)) {
          return respond(req, { ok: false, msg: "这个邮箱没有云端存档，无法转移" });
        }
        const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        const { error } = await db.from("catball_transfer_codes").upsert(
          { email, code, expires_at: new Date(Date.now() + TRANSFER_CODE_TTL_MS).toISOString() },
          { onConflict: "email" }
        );
        if (error) throw error;
        await sendTransferEmail(email, code);
        return respond(req, { ok: true, msg: "转移验证码已发送到旧账户邮箱，请查收" });
      }
      if (type === "transfer-verify") {
        const email = normalizeEmail(body.email);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!validEmail(email) || !/^\d{6}$/.test(code)) {
          return respond(req, { ok: false, msg: "邮箱或验证码格式不正确" });
        }
        const { data, error } = await db.from("catball_transfer_codes")
          .select("code,expires_at").eq("email", email).maybeSingle();
        if (error) throw error;
        if (!data || new Date(data.expires_at).getTime() <= Date.now()) {
          return respond(req, { ok: false, msg: "验证码不存在或已过期" });
        }
        if (String(data.code) !== code) return respond(req, { ok: false, msg: "验证码错误" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        await db.from("catball_transfer_codes").delete().eq("email", email);
        return respond(req, {
          ok: true,
          msg: "旧账户邮箱验证成功",
          transferToken: await signToken(email, "transfer", 10 * 60),
          email,
        });
      }
      if (type === "transfer-create") {
        let email: string;
        try {
          email = await authenticatePurpose(body.transferToken, "transfer");
        } catch (error) {
          return authFailure(req, error, "旧账户邮箱验证已过期，请重新验证");
        }
        return await handleTransferCreate(req, email, body);
      }
      if (type === "transfer-claim") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录新账户");
        }
        return await handleTransferClaim(req, email, body);
      }
      if (type === "guest-transfer-create") {
        return await handleGuestTransferCreate(req, body);
      }
      if (type === "guest-transfer-claim") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录目标账户");
        }
        return await handleGuestTransferClaim(req, email, body);
      }
      if (type === "guest-transfer-status") {
        return await handleGuestTransferStatus(req, body);
      }
      if (type === "transfer-history") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        return await handleTransferHistory(req, email);
      }
      if (type === "create-code") {
        const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
        const points = Number(body.points);
        if (!/^[A-Z0-9_-]{4,64}$/.test(code) || !Number.isSafeInteger(points) || points < 15 || points > 40) {
          return respond(req, { ok: false, msg: "礼品码或积分档位无效" });
        }
        const { error } = await db.from("gift_codes").insert({ code, points });
        if (error) {
          if (error.code === "23505") return respond(req, { ok: false, msg: "礼品码重复，请重新生成" });
          throw error;
        }
        return respond(req, { ok: true, msg: "礼品码已生成", code, points });
      }
      if (type === "check-token") {
        try {
          const email = await authenticate(body.token);
          const insider = await getInsiderFlag(db, email);
          return respond(req, { ok: true, msg: "身份有效", email, insider });
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
      }
      if (["load", "sync", "redeem", "logout", "preview-load", "preview-sync", "preview-economy-action", "preview-lottery-state", "preview-lottery-buy", "preview-lottery-settle"].includes(String(type))) {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        if (type === "load") {
          const profile = await loadProfile(email);
          return respond(req, {
            ok: true,
            msg: profile ? "存档已读取" : "暂无云端存档",
            state: profile ? rowState(profile) : null,
            revision: profile ? Number(profile.revision) : 0,
            email,
          });
        }
        if (type === "sync") return await handleSync(req, email, body);
        if (type === "preview-load") return await handlePreviewLoad(req, email);
        if (type === "preview-sync") return await handlePreviewSync(req, email);
        if (type === "preview-economy-action") return await handlePreviewEconomyAction(req, email, body);
        if (type === "preview-lottery-state") return await handlePreviewLotteryState(req, email);
        if (type === "preview-lottery-buy") return await handlePreviewLotteryBuy(req, email, body);
        if (type === "preview-lottery-settle") return await handlePreviewLotterySettle(req, email, body);
        if (type === "redeem") return await handleRedeem(req, email, body);
        return respond(req, { ok: true, msg: "已退出登录（令牌到期后自动失效）", email });
      }
      return respond(req, { ok: false, msg: "不支持的请求类型" }, 400);
    } catch (error) {
      console.error("main function error", error);
      if (isEmailDeliveryError(error)) {
        return respond(req, {
          ok: false,
          code: "EMAIL_UNAVAILABLE",
          msg: "邮箱发信服务暂时不可用，请稍后再试；已注册用户也可以直接用密码登录",
        }, 502);
      }
      return respond(req, { ok: false, msg: error instanceof Error ? error.message : "服务器暂时不可用" }, 500);
    }
  }
}
