import { createClient } from "jsr:@supabase/supabase-js@2";
import { corsHeaders } from "npm:@supabase/supabase-js@2/cors";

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

const ACTIVATION_CODE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVATION_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const USERNAME_PATTERN = /^[A-Za-z0-9_\-\u4e00-\u9fff]{3,20}$/u;
const RESERVED_USERNAMES = new Set(["public", "admin", "root", "system", "catball", "站长", "猫球"]);

function normalizeUsername(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeUsernameKey(value: unknown): string {
  return normalizeUsername(value).toLowerCase();
}

function validUsername(value: string): boolean {
  return USERNAME_PATTERN.test(value) && !RESERVED_USERNAMES.has(value.toLowerCase());
}

function normalizeActivationCode(value: unknown): string {
  const raw = typeof value === "string" ? value.toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
  // 展示格式是 AC-XXXX-XXXX；如果用户直接输入 8 位码且恰好以 AC 开头，不能误删。
  return raw.length > 8 && raw.startsWith("AC") ? raw.slice(2) : raw;
}

function displayActivationCode(code: string): string {
  return code.length === 8 ? `AC-${code.slice(0, 4)}-${code.slice(4)}` : code;
}

function makeActivationCode(): string {
  const values = crypto.getRandomValues(new Uint32Array(8));
  return Array.from(values, (value) => ACTIVATION_CODE_ALPHABET[value % ACTIVATION_CODE_ALPHABET.length]).join("");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function internalUsernameEmail(usernameKey: string): Promise<string> {
  return `u-${(await sha256Hex(usernameKey)).slice(0, 24)}@users.catball.local`;
}

async function loadUsernameAccount(
  db: ReturnType<typeof createClient>,
  email: string,
) {
  const { data, error } = await db.from("catball_username_accounts")
    .select("username_key,username,email,activated,created_at,activated_at")
    .eq("email", normalizeEmail(email))
    .maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") return null;
    throw error;
  }
  return data as Record<string, unknown> | null;
}

async function activeMembershipEmail(
  db: ReturnType<typeof createClient>,
  email: string,
): Promise<boolean> {
  try {
    const row = await loadMembershipRow(db, email);
    const tier = membershipTier(row?.tier);
    const expiresAt = row?.expires_at ? new Date(String(row.expires_at)).getTime() : 0;
    return Boolean(tier && expiresAt > Date.now());
  } catch (error) {
    if (error instanceof Error && error.message === "MEMBERSHIP_SETUP_REQUIRED") return false;
    if (isMembershipPermissionError(error)) return false;
    throw error;
  }
}

function activationCodeStatusPayload(
  email: string,
  isAdmin: boolean,
  isMember: boolean,
  usedCount: number,
  codes: Record<string, unknown>[],
  oldestCreatedAt = "",
) {
  const unlimited = isAdmin;
  const limit = unlimited ? -1 : (isMember ? 5 : 1);
  const remaining = unlimited ? -1 : Math.max(limit - usedCount, 0);
  const nextAvailableAt = !unlimited && remaining <= 0 && oldestCreatedAt
    ? new Date(new Date(oldestCreatedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString()
    : "";
  return {
    ok: true,
    eligible: true,
    email,
    unlimited,
    isAdmin,
    member: isMember,
    limit,
    used: usedCount,
    remaining,
    windowDays: 7,
    nextAvailableAt,
    codes,
  };
}

const SHARED_DEFAULT_EMAIL = "public@catball.local";
const SHARED_USERNAME = "PUBLIC";

type SharedAccountSetting = {
  enabled: boolean;
  email: string;
  username: string;
  setupRequired: boolean;
};

async function getSharedAccountSetting(
  db: ReturnType<typeof createClient>,
): Promise<SharedAccountSetting> {
  const { data, error } = await db.from("catball_site_settings")
    .select("value")
    .eq("key", "shared_account")
    .maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") {
      return { enabled: false, email: SHARED_DEFAULT_EMAIL, username: SHARED_USERNAME, setupRequired: true };
    }
    throw error;
  }
  const value = data?.value && typeof data.value === "object"
    ? data.value as Record<string, unknown>
    : {};
  return {
    enabled: value.enabled === true,
    email: normalizeEmail(value.email) || SHARED_DEFAULT_EMAIL,
    username: String(value.username || SHARED_USERNAME).trim().toUpperCase() || SHARED_USERNAME,
    setupRequired: false,
  };
}

function isSharedEmail(email: string, setting: SharedAccountSetting): boolean {
  return normalizeEmail(email) === normalizeEmail(setting.email);
}

function resolveSharedLoginId(value: unknown, setting: SharedAccountSetting): string {
  const loginId = normalizeEmail(value);
  return loginId === setting.username.toLowerCase() ? setting.email : loginId;
}

class SharedDisabledError extends Error {
  constructor() {
    super("共用账户已被站长关闭");
    this.name = "SharedDisabledError";
  }
}

async function ensureSharedAccountEnabled(
  db: ReturnType<typeof createClient>,
  email: string,
): Promise<SharedAccountSetting | null> {
  const setting = await getSharedAccountSetting(db);
  if (!isSharedEmail(email, setting)) return null;
  if (!setting.enabled) throw new SharedDisabledError();
  return setting;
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

let dbClient: ReturnType<typeof createClient> | null = null;

async function getDb() {
  if (dbClient) return dbClient;
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("Supabase 环境变量缺失");
  dbClient = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { "x-client-info": "catball-edge-singleton" } },
  });
  return dbClient;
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
  if (error instanceof SharedDisabledError) {
    return respond(req, {
      ok: false,
      code: "SHARED_DISABLED",
      msg: "共用账户已被站长关闭，请联系站长重新开启",
    }, 403);
  }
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
  const sharedSetting = await getSharedAccountSetting(db);
  const isShared = isSharedEmail(email, sharedSetting);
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
    shared: isShared,
    previewEnabled: isAdmin ? true : previewOpen,
    previewOpen,
    canApply: !isShared && !isInsider && (!application || application.status === "rejected"),
    applyBlockedReason: isShared ? "共用账户不能申请 Insider 资格。" : "",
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
  const sharedSetting = await getSharedAccountSetting(db);
  if (isSharedEmail(email, sharedSetting)) {
    return respond(req, { ok: false, msg: "共用账户不能申请 Insider 资格" }, 403);
  }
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
  const sharedSetting = await getSharedAccountSetting(db);
  if (isSharedEmail(email, sharedSetting)) {
    return respond(req, {
      ok: true,
      allowed: false,
      loginRequired: false,
      insider: false,
      previewEnabled: false,
      reason: "共用账户不能申请或使用 Insider 预览空间。",
    });
  }
  const previewOpen = await getInsiderPreviewEnabled(db);
  if (isAdmin) {
    return respond(req, {
      ok: true,
      allowed: true,
      isAdmin: true,
      insider: true,
      previewEnabled: true,
      previewOpen,
      reason: "",
    });
  }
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

function beijingDateKey(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function randomInt(min: number, max: number): number {
  const span = Math.max(1, max - min + 1);
  return min + (crypto.getRandomValues(new Uint32Array(1))[0] % span);
}

async function handleSharedGiftClaim(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  body: Record<string, unknown>,
) {
  const setting = await getSharedAccountSetting(db);
  if (!isSharedEmail(email, setting)) {
    return respond(req, { ok: false, msg: "只有共用账户可以直接领取积分" }, 403);
  }
  if (!setting.enabled) {
    return respond(req, { ok: false, code: "SHARED_DISABLED", msg: "共用账户已被站长关闭" }, 403);
  }

  const kind = body.kind === "sign" ? "sign" : body.kind === "fortune" ? "fortune" : "";
  if (!kind) return respond(req, { ok: false, msg: "奖励类型不正确" }, 400);

  let points = 0;
  let missed = false;
  let message = "";
  if (kind === "fortune") {
    const level = typeof body.level === "string" ? body.level.trim() : "";
    const rules: Record<string, { rate: number; min: number; max: number }> = {
      "小吉": { rate: 45, min: 5, max: 20 },
      "中吉": { rate: 60, min: 15, max: 40 },
      "大吉": { rate: 95, min: 25, max: 70 },
    };
    const rule = rules[level];
    if (!rule) return respond(req, { ok: false, msg: "吉运档位不正确" }, 400);
    if (randomInt(1, 100) > rule.rate) {
      missed = true;
      message = "这次没摇中喵……明天再来~";
    } else {
      points = randomInt(rule.min, rule.max);
    }
  } else {
    points = randomInt(15, 40);
    message = "连续签到积分已直接到账";
  }

  if (missed) {
    return respond(req, { ok: true, awarded: false, points: 0, email: setting.username, msg: message });
  }

  const { data, error } = await db.rpc("catball_shared_gift_claim", {
    p_email: setting.email,
    p_kind: kind,
    p_claim_key: beijingDateKey(),
    p_points: points,
  });
  if (error) {
    if ((error as { code?: string }).code === "PGRST202" || (error as { code?: string }).code === "42883") {
      return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "共用账户积分功能尚未初始化，请先执行最新数据库迁移" }, 500);
    }
    throw error;
  }
  const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond(req, {
      ok: false,
      msg: String(row?.msg || "领取失败，请稍后再试"),
      points: Number(row?.points) || 0,
      remaining: Number(row?.points) || 0,
      revision: Number(row?.revision) || 0,
    }, 409);
  }

  return respond(req, {
    ok: true,
    awarded: true,
    points: Number(row.awarded) || points,
    remaining: Number(row.points) || 0,
    revision: Number(row.revision) || 0,
    state: row.state || null,
    email: setting.username,
    msg: String(row.msg || message || "积分已直接到账"),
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

let nodemailerPromise: Promise<any> | null = null;
let bcryptPromise: Promise<any> | null = null;

async function getNodemailer() {
  nodemailerPromise ??= import("npm:nodemailer").then((mod) => mod.default || mod);
  return nodemailerPromise;
}

async function getBcrypt() {
  bcryptPromise ??= import("npm:bcryptjs@2.4.3").then((mod) => mod.default || mod);
  return bcryptPromise;
}

let smtpTransportCache: { key: string; transport: Promise<any> } | null = null;

async function getSmtpTransport(config: SmtpConfig): Promise<any> {
  const key = [config.host, config.port, config.user, config.from, config.pass].join("|");
  if (smtpTransportCache?.key === key) return smtpTransportCache.transport;
  const nodemailer = await getNodemailer();
  const debug = Deno.env.get("SMTP_DEBUG") === "1";
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    requireTLS: config.port === 587,
    pool: true,
    maxConnections: 1,
    maxMessages: 100,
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
    // 登录邮件最多等 8 秒建连、8 秒握手、15 秒传输，避免请求被一个坏连接拖到 30 秒。
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: debug,
    debug,
  });
  smtpTransportCache = { key, transport: Promise.resolve(transport) };
  return smtpTransportCache.transport;
}

async function createSmtpTransport(config: SmtpConfig) {
  return getSmtpTransport(config);
}

function isEmailDeliveryError(error: unknown): boolean {
  const err = error as { code?: string; responseCode?: number; message?: string };
  return (
    err?.code === "EAUTH" ||
    err?.code === "ECONNECTION" ||
    err?.code === "ETIMEDOUT" ||
    err?.code === "ESOCKET" ||
    err?.code === "ECONNRESET" ||
    err?.code === "ENOTFOUND" ||
    err?.code === "EPROTOCOL" ||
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
  const db = await getDb();
  // 封禁状态和共用账户开关互不依赖，并发查询可少一次串行往返。
  const [banned, sharedSetting] = await Promise.all([
    getBanRecord(db, email),
    getSharedAccountSetting(db),
  ]);
  if (banned) throw new AccountBannedError(String(banned.reason || ""));
  if (isSharedEmail(email, sharedSetting) && !sharedSetting.enabled) throw new SharedDisabledError();
  return email;
}

async function authenticatePurpose(token: unknown, purpose: string): Promise<string> {
  const payload = await readTokenPayload(token);
  if (payload.purpose !== purpose) throw new Error("UNAUTHORIZED");
  const email = normalizeEmail(payload.sub || payload.email);
  if (!validEmail(email)) throw new Error("UNAUTHORIZED");
  const db = await getDb();
  const [banned, sharedSetting] = await Promise.all([
    getBanRecord(db, email),
    getSharedAccountSetting(db),
  ]);
  if (banned) throw new AccountBannedError(String(banned.reason || ""));
  if (isSharedEmail(email, sharedSetting) && !sharedSetting.enabled) throw new SharedDisabledError();
  return email;
}

async function sendLoginEmail(email: string, code: string) {
  const config = getSmtpConfig();
  const transport = await createSmtpTransport(config);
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
  const transport = await createSmtpTransport(config);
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
  const transport = await createSmtpTransport(config);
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
    !["", "sign", "scooter", "ingot", "glasses", "magnifier", "lucky", "topcat"].includes(equipped)) {
    throw new Error("已装备装扮格式无效");
  }
  result.equipped = equipped;
  result.luckyPermanent = value.luckyPermanent === true;
  result.brushOwned = value.brushOwned === true;
  result.catballFightLicense = value.catballFightLicense === true;
  const licenseSince = value.catballFightLicenseSince ?? 0;
  if (typeof licenseSince !== "number" || !Number.isFinite(licenseSince) || licenseSince < 0 || licenseSince > 8640000000000000) {
    throw new Error("Catball Fight 许可证时间格式无效");
  }
  result.catballFightLicenseSince = licenseSince;
  result.catballFightPreorder = value.catballFightPreorder === true;
  result.catballFightDlcWenyan = value.catballFightDlcWenyan === true;
  const dlcWenyanSince = value.catballFightDlcWenyanSince ?? 0;
  if (typeof dlcWenyanSince !== "number" || !Number.isFinite(dlcWenyanSince) || dlcWenyanSince < 0 || dlcWenyanSince > 8640000000000000) {
    throw new Error("文言 DLC 购买时间格式无效");
  }
  result.catballFightDlcWenyanSince = dlcWenyanSince;
  result.catballFightDlcCs = value.catballFightDlcCs === true;
  const dlcCsSince = value.catballFightDlcCsSince ?? 0;
  if (typeof dlcCsSince !== "number" || !Number.isFinite(dlcCsSince) || dlcCsSince < 0 || dlcCsSince > 8640000000000000) {
    throw new Error("CS DLC 购买时间格式无效");
  }
  result.catballFightDlcCsSince = dlcCsSince;
  result.catballFightTrialUsed = value.catballFightTrialUsed === true;
  const trialStartedAt = value.catballFightTrialStartedAt ?? 0;
  const trialUntil = value.catballFightTrialUntil ?? 0;
  for (const [field, item] of [["开始时间", trialStartedAt], ["结束时间", trialUntil]] as const) {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 8640000000000000) {
      throw new Error(`Catball Fight 试用${field}格式无效`);
    }
  }
  result.catballFightTrialStartedAt = trialStartedAt;
  result.catballFightTrialUntil = trialUntil;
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

type DlcProduct = {
  id: string;
  title: string;
  price: number;
  inventoryKey: string;
  sinceKey: string;
  requiresLicense: boolean;
  hidden: boolean;
};

const CATBALL_DLC_DEFAULTS: Record<string, DlcProduct> = {
  "catball-fight-wenyan": {
    id: "catball-fight-wenyan",
    title: "文言语言包",
    price: 30,
    inventoryKey: "catballFightDlcWenyan",
    sinceKey: "catballFightDlcWenyanSince",
    requiresLicense: false,
    hidden: false,
  },
  "catball-fight-cs": {
    id: "catball-fight-cs",
    title: "反恐行动 · CS 模式",
    price: 180,
    inventoryKey: "catballFightDlcCs",
    sinceKey: "catballFightDlcCsSince",
    requiresLicense: true,
    hidden: false,
  },
};

const CATBALL_DLC_KEYS = Object.values(CATBALL_DLC_DEFAULTS).map((item) => ({
  inventoryKey: item.inventoryKey,
  sinceKey: item.sinceKey,
}));

function effectiveDlcPrice(item: Record<string, unknown>, fallback: number): number {
  const base = Number(item.price);
  let price = Number.isSafeInteger(base) && base >= 0 ? base : fallback;
  const discount = isPlainObject(item.discount) ? item.discount : null;
  const now = Date.now();
  const startAt = Number(discount?.startAt) || 0;
  const endAt = Number(discount?.endAt) || 0;
  const inWindow = (!startAt || now >= startAt) && (!endAt || now <= endAt);
  if (discount?.enabled === true && inWindow) {
    const value = Number(discount.value);
    if (Number.isFinite(value) && value >= 0) {
      if (discount.type === "percent") {
        price = Math.max(0, Math.round(price * (1 - Math.min(100, value) / 100)));
      } else if (discount.type === "amount") {
        price = Math.max(0, Math.round(price - value));
      }
    }
  }
  return price;
}

async function loadDlcProduct(db: ReturnType<typeof createClient>, id: string): Promise<DlcProduct | null> {
  const fallback = CATBALL_DLC_DEFAULTS[id];
  if (!fallback) return null;
  let saved: Record<string, unknown> | null = null;
  try {
    const { data, error } = await db.from("catball_site_settings")
      .select("value")
      .eq("key", "store_catalog")
      .maybeSingle();
    if (error) throw error;
    const value = data?.value && typeof data.value === "object" ? data.value as Record<string, unknown> : {};
    const rawItems = Array.isArray(value.items)
      ? value.items
      : value.items && typeof value.items === "object"
        ? Object.values(value.items as Record<string, unknown>)
        : [];
    saved = rawItems.find((item) => isPlainObject(item) && String(item.id || "") === id) as Record<string, unknown> || null;
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== "42P01") {
      console.error("dlc product settings read failed", error);
    }
  }
  const merged = saved ? { ...fallback, ...saved } : fallback;
  return {
    id,
    title: typeof merged.title === "string" && merged.title.trim() ? merged.title.trim().slice(0, 80) : fallback.title,
    price: effectiveDlcPrice(saved || {}, fallback.price),
    inventoryKey: fallback.inventoryKey,
    sinceKey: fallback.sinceKey,
    requiresLicense: fallback.requiresLicense,
    hidden: merged.hidden === true,
  };
}

async function handlePurchaseDlc(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const dlcId = typeof body.dlcId === "string" ? body.dlcId.trim() : "";
  if (!CATBALL_DLC_DEFAULTS[dlcId]) return respond(req, { ok: false, msg: "DLC 不存在" }, 400);
  const product = await loadDlcProduct(db, dlcId);
  if (!product) return respond(req, { ok: false, msg: "DLC 不存在" }, 400);
  const current = await loadProfile(email, db);
  if (!current) return respond(req, { ok: false, msg: "云端存档还没初始化，请先刷新账号" }, 409);
  const inventory = sanitizeInventory(current.inventory);
  if (product.requiresLicense && inventory.catballFightLicense !== true) {
    return respond(req, {
      ok: false,
      code: "LICENSE_REQUIRED",
      msg: "请先拥有 Catball Fight 基础许可证，再购买这个 DLC",
      state: rowState(current),
      revision: Number(current.revision),
    }, 409);
  }
  if (inventory[product.inventoryKey] === true) {
    return respond(req, {
      ok: true,
      alreadyOwned: true,
      msg: "该账号已经拥有这个 DLC",
      state: rowState(current),
      revision: Number(current.revision),
    });
  }
  if (product.hidden) {
    return respond(req, {
      ok: false,
      code: "DLC_HIDDEN",
      msg: "这个 DLC 暂时未上架",
      state: rowState(current),
      revision: Number(current.revision),
    }, 409);
  }
  const currentPoints = Number(current.points);
  if (!Number.isSafeInteger(currentPoints) || currentPoints < product.price) {
    return respond(req, {
      ok: false,
      code: "POINTS_REQUIRED",
      msg: `积分不足，这个 DLC 需要 ${product.price} 积分`,
      state: rowState(current),
      revision: Number(current.revision),
    }, 409);
  }
  const nextInventory: Record<string, unknown> = { ...inventory };
  nextInventory[product.inventoryKey] = true;
  nextInventory[product.sinceKey] = Date.now();
  // 保留旧版文言 DLC 的亚毫秒兼容标记，老客户端仍能识别。
  if (product.id === "catball-fight-wenyan") {
    const licenseSince = Number(nextInventory.catballFightLicenseSince) || 0;
    nextInventory.catballFightLicenseSince = licenseSince > 0
      ? licenseSince + 0.5 - (licenseSince % 1)
      : Date.now() + 0.5;
  }
  const currentRevision = Number(current.revision);
  const { data, error } = await db.from("catball_profiles")
    .update({
      points: currentPoints - product.price,
      inventory: nextInventory,
      revision: currentRevision + 1,
      updated_at: new Date().toISOString(),
    })
    .eq("email", email)
    .eq("revision", currentRevision)
    .select(PROFILE_SELECT)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    const latest = await loadProfile(email, db);
    return respond(req, {
      ok: false,
      code: "REVISION_CONFLICT",
      msg: "账号刚在其他设备更新过，请刷新后重试",
      state: latest ? rowState(latest) : null,
      revision: latest ? Number(latest.revision) : 0,
    }, 409);
  }
  return respond(req, {
    ok: true,
    msg: "购买成功",
    price: product.price,
    state: rowState(data),
    revision: Number(data.revision),
  });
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

async function loadProfile(email: string, db?: ReturnType<typeof createClient>) {
  const client = db || await getDb();
  const { data, error } = await client.from("catball_profiles").select(PROFILE_SELECT).eq("email", email).maybeSingle();
  if (error) throw error;
  return data;
}

async function loadPreviewProfile(email: string, db?: ReturnType<typeof createClient>) {
  const client = db || await getDb();
  const { data, error } = await client.from("catball_profiles").select(PREVIEW_SELECT).eq("email", email).maybeSingle();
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

function mainSetupRequired(req: Request) {
  return respond(req, {
    ok: false,
    code: "SETUP_REQUIRED",
    msg: "主站大抽奖还在初始化，请先执行 20261227_main_lottery.sql",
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

async function handlePreviewLoad(req: Request, email: string) {
  const db = await getDb();
  const { data, error } = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond(req, { ok: false, msg: String(row?.msg || "预览存档读取失败") }, 500);
  }
  return respond(req, {
    ok: true,
    msg: String(row.msg || "预览存档已读取"),
    state: row.state,
    revision: Number(row.revision || 0),
    email,
  });
}

async function handlePreviewSync(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const baseRevision = nonNegativeInteger(body.baseRevision ?? 0, "预览存档版本");
  const state = sanitizeState(body.state);
  const current = await loadPreviewProfile(email, db);
  if (!current) {
    return respond(req, {
      ok: false,
      code: "SETUP_REQUIRED",
      msg: "账号存档不存在，请先登录主站并同步一次",
    }, 409);
  }
  if (Number(current.preview_revision) !== baseRevision) {
    return respond(req, {
      ok: false,
      code: "REVISION_CONFLICT",
      msg: "预览存档已在其他设备更新，请使用最新数据",
      state: rowPreviewState(current),
      revision: Number(current.preview_revision || 0),
    });
  }
  const { data, error } = await db.from("catball_profiles").update({
    preview_points: state.points,
    preview_food: state.food,
    preview_inventory: state.inventory,
    preview_revision: baseRevision + 1,
    preview_updated_at: new Date().toISOString(),
  }).eq("email", email).eq("preview_revision", baseRevision)
    .select(PREVIEW_SELECT).maybeSingle();
  if (error) {
    if (missingPreviewSchema(error)) return previewSetupRequired(req);
    throw error;
  }
  if (!data) {
    const latest = await loadPreviewProfile(email, db);
    return respond(req, {
      ok: false,
      code: "REVISION_CONFLICT",
      msg: "预览存档已在其他设备更新，请使用最新数据",
      state: latest ? rowPreviewState(latest) : null,
      revision: latest ? Number(latest.preview_revision || 0) : 0,
    });
  }
  return respond(req, {
    ok: true,
    msg: "预览存档已同步",
    state: rowPreviewState(data),
    revision: Number(data.preview_revision || 0),
  });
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
  const p = beijingParts(now);
  const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  const monthText = pad2(p.month);
  const baseStart = Date.parse(`${p.year}-${monthText}-01T00:00:00+08:00`);
  const startAt = p.year === 2026 && p.month === 12
    ? Math.max(baseStart, Date.parse("2026-12-08T00:00:00+08:00"))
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
    winning: previewWinningNumber(`monthly-${p.year}-${monthText}`, drawAt),
  };
}

// 与客户端原算法一致：同一期次、同一开奖时间，永远得到同一个号码。
function previewWinningNumber(roundId: string, drawAt: number): string {
  let hash = 2166136261;
  const text = `catball-lucky|${roundId}|${drawAt}`;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const digits: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    hash ^= hash >>> 15;
    hash = Math.imul(hash, 0x2c1b3c6d);
    hash ^= hash >>> 12;
    digits.push((hash >>> 0) % 6);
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
    winning: round.winning,
  }, { onConflict: "scope,round_id", ignoreDuplicates: true });
  if (error) throw error;
}

async function ensureMainRound(db: ReturnType<typeof createClient>, round: ReturnType<typeof previewActiveRound>) {
  const { error } = await db.from("catball_lottery_rounds").upsert({
    scope: "main",
    round_id: round.id,
    start_at: new Date(round.startAt).toISOString(),
    draw_at: new Date(round.drawAt).toISOString(),
    winning: round.winning,
  }, { onConflict: "scope,round_id", ignoreDuplicates: true });
  if (error) throw error;
}

async function loadMainRound(db: ReturnType<typeof createClient>, round: ReturnType<typeof previewActiveRound>) {
  const { data, error } = await db.from("catball_lottery_rounds")
    .select("start_at,draw_at,winning")
    .eq("scope", "main")
    .eq("round_id", round.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("本期抽奖尚未初始化");
  return {
    ...round,
    startAt: Date.parse(String(data.start_at)),
    drawAt: Date.parse(String(data.draw_at)),
    winning: String(data.winning || round.winning),
  };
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

async function settleDueMainRounds(db: ReturnType<typeof createClient>, email: string) {
  const { data: tickets, error } = await db.from("catball_lottery_tickets")
    .select("round_id")
    .eq("scope", "main")
    .eq("email", email)
    .is("settled_at", null);
  if (error) throw error;
  const roundIds = [...new Set((tickets || []).map((ticket) => String(ticket.round_id || "")).filter(Boolean))];
  for (const roundId of roundIds) {
    const { data: round, error: roundError } = await db.from("catball_lottery_rounds")
      .select("draw_at")
      .eq("scope", "main")
      .eq("round_id", roundId)
      .maybeSingle();
    if (roundError) throw roundError;
    if (!round || Date.now() < Date.parse(String(round.draw_at || ""))) continue;
    const { data: settle, error: settleError } = await db.rpc("catball_main_lottery_settle", {
      p_email: email,
      p_round_id: roundId,
    }).single();
    if (settleError) throw settleError;
    if (!settle || (settle as Record<string, unknown>).ok !== true) {
      throw new Error(String((settle as Record<string, unknown> | null)?.msg || "往期抽奖结算失败"));
    }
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
  const round = previewActiveRound();
  await ensurePreviewRound(db, round);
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
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(requestId)) {
    return respond(req, { ok: false, msg: "投注请求编号无效，请重试" }, 400);
  }
  const init = await db.rpc("catball_preview_init", { p_email: email }).single();
  if (init.error) {
    if (missingPreviewSchema(init.error)) return previewSetupRequired(req);
    throw init.error;
  }
  if (!init.data || init.data.ok !== true) {
    return respond(req, { ok: false, msg: String(init.data?.msg || "预览存档初始化失败") }, 500);
  }
  const round = previewActiveRound();
  await ensurePreviewRound(db, round);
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

async function handleMainLotteryState(req: Request, email: string) {
  const db = await getDb();
  const profile = await loadProfile(email);
  if (!profile) {
    return respond(req, {
      ok: false,
      code: "NO_ARCHIVE",
      msg: "云存档尚未创建，请先让当前账号同步一次猫球数据",
    }, 409);
  }
  const initialRound = previewActiveRound();
  await ensureMainRound(db, initialRound);
  const round = await loadMainRound(db, initialRound);
  await settleDueMainRounds(db, email);
  const { data: settle, error: settleError } = await db.rpc("catball_main_lottery_settle", {
    p_email: email,
    p_round_id: round.id,
  }).single();
  if (settleError) {
    if (missingPreviewSchema(settleError)) return mainSetupRequired(req);
    throw settleError;
  }
  const settleRow = settle as Record<string, unknown>;
  if (!settleRow || settleRow.ok !== true) {
    return respond(req, { ok: false, msg: String(settleRow?.msg || "抽奖存档读取失败") }, 500);
  }
  const { data: tickets, error: ticketError } = await db.from("catball_lottery_tickets")
    .select("id,number,created_at,tier,matched,reward,settled_at")
    .eq("scope", "main")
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

async function handleMainLotteryBuy(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const number = typeof body.number === "string" ? body.number.trim() : "";
  if (!/^[0-5]{3}$/.test(number)) {
    return respond(req, { ok: false, msg: "号码必须是三位 0~5 的数字" }, 400);
  }
  const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
  if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/.test(requestId)) {
    return respond(req, { ok: false, msg: "投注请求编号无效，请重试" }, 400);
  }
  const profile = await loadProfile(email);
  if (!profile) {
    return respond(req, {
      ok: false,
      code: "NO_ARCHIVE",
      msg: "云存档尚未创建，请先让当前账号同步一次猫球数据",
    }, 409);
  }
  const initialRound = previewActiveRound();
  await ensureMainRound(db, initialRound);
  const round = await loadMainRound(db, initialRound);
  if (Date.now() < round.startAt) return respond(req, { ok: false, msg: "本期抽奖尚未开始" }, 409);
  if (Date.now() >= round.drawAt) return respond(req, { ok: false, msg: "本期已经截止，不能再投注" }, 409);
  const { data, error } = await db.rpc("catball_main_lottery_buy", {
    p_email: email,
    p_round_id: round.id,
    p_number: number,
    p_request_id: requestId,
  }).single();
  if (error) {
    if (missingPreviewSchema(error)) return mainSetupRequired(req);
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

async function handleSync(req: Request, email: string, body: Record<string, unknown>) {
  const db = await getDb();
  const baseRevision = nonNegativeInteger(body.baseRevision ?? 0, "存档版本");
  const state = sanitizeState(body.state);
  const current = await loadProfile(email, db);
  if ((current && Number(current.revision) !== baseRevision) || (!current && baseRevision !== 0)) {
    return conflict(req, current);
  }
  // DLC 只能通过 purchase-dlc 接口写入，普通同步不能把库存里的 DLC 标记改成 true。
  const currentInventory: Record<string, unknown> = current ? sanitizeInventory(current.inventory) : {};
  for (const keys of CATBALL_DLC_KEYS) {
    const ownsIt = currentInventory[keys.inventoryKey] === true;
    state.inventory[keys.inventoryKey] = ownsIt;
    state.inventory[keys.sinceKey] = ownsIt ? currentInventory[keys.sinceKey] : 0;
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
    if (!data) return conflict(req, await loadProfile(email, db));
    return respond(req, { ok: true, msg: "存档已同步", state: rowState(data), revision: Number(data.revision) });
  }
  const { data, error } = await db.from("catball_profiles").insert({
    email,
    ...values,
    revision: 1,
  }).select(PROFILE_SELECT).single();
  if (error) {
    if (error.code === "23505") return conflict(req, await loadProfile(email, db));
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

  let membershipTier = "";
  try {
    const { data: gift } = await db.from("gift_codes")
      .select("membership_tier")
      .eq("code", code)
      .maybeSingle();
    if (gift?.membership_tier) membershipTier = String(gift.membership_tier);
  } catch (error) {
    console.warn("读取会员礼品卡档位失败，按普通积分码处理", error);
  }

  let redeemDays = 0;
  if (membershipTier) {
    const { data: gift, error: giftError } = await db.from("gift_codes")
      .select("membership_days,membership_months")
      .eq("code", code)
      .maybeSingle();
    if (giftError) {
      console.error("会员礼品卡按天字段读取失败", giftError);
      return respond(req, {
        ok: false,
        msg: "会员礼品功能尚未初始化，请先在 Supabase 执行 20261220_membership_gift_days.sql。",
      }, 500);
    }
    redeemDays = Number(gift?.membership_days)
      || (Number(gift?.membership_months) || 0) * 30;
  }

  const { data, error } = membershipTier
    ? await db.rpc("catball_redeem_membership_days_v2", {
      p_email: email,
      p_code: code,
      p_request_id: requestId,
    }).single()
    : await db.rpc("catball_redeem", {
      p_email: email,
      p_code: code,
      p_request_id: requestId,
    }).single();
  if (error) throw error;
  const row = data as Record<string, unknown>;
  return respond(req, {
    ok: Boolean(row.ok),
    msg: row.msg,
    state: row.state,
    revision: Number(row.revision || 0),
    points: row.membership_tier ? 0 : Number(row.awarded || 0),
    membership: row.membership_tier
      ? {
        tier: String(row.membership_tier),
        days: Number(row.membership_days) || redeemDays,
        expiresAt: String(row.membership_expires_at || ""),
      }
      : null,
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


// ===================== 猫球会员 =====================
type MembershipTier = "super" | "pro" | "ultimate";

const MEMBERSHIP_PRICES: Record<MembershipTier, Record<1 | 6, number>> = {
  super: { 1: 100, 6: 500 },
  pro: { 1: 200, 6: 1000 },
  ultimate: { 1: 1500, 6: 7500 },
};
const MEMBERSHIP_LABELS: Record<MembershipTier, string> = {
  super: "Catball Super",
  pro: "Catball Pro",
  ultimate: "Catball Ultimate",
};
const MEMBERSHIP_PVP_BONUS: Record<MembershipTier, number> = {
  super: 10,
  pro: 50,
  ultimate: 90,
};

function membershipTier(value: unknown): MembershipTier | null {
  const tier = String(value || "").trim().toLowerCase();
  return tier === "super" || tier === "pro" || tier === "ultimate" ? tier : null;
}

function membershipMonths(value: unknown): 1 | 6 | null {
  const months = Number(value);
  return months === 1 || months === 6 ? months : null;
}

function membershipDays(value: unknown): number | null {
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 730 ? days : null;
}

function isMembershipSetupError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "42P01" || code === "42883";
}

function isMembershipPermissionError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "42501";
}

function membershipSetupRequired(req: Request): Response {
  return respond(req, {
    ok: false,
    code: "SETUP_REQUIRED",
    msg: "会员表尚未初始化，请先在 Supabase SQL Editor 执行 20261219_membership.sql。",
  });
}

function membershipGrantRequired(req: Request): Response {
  return respond(req, {
    ok: false,
    code: "SETUP_REQUIRED",
    msg: "会员表缺少 service_role 权限，请执行 20261220_membership_grants.sql 后再试。",
  });
}

async function loadMembershipRow(
  db: ReturnType<typeof createClient>,
  email: string,
) {
  const { data, error } = await db.from("catball_memberships")
    .select("email,tier,expires_at,trial_used,updated_at")
    .eq("email", email)
    .maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") throw new Error("MEMBERSHIP_SETUP_REQUIRED");
    throw error;
  }
  return data as Record<string, unknown> | null;
}

function membershipPayload(row: Record<string, unknown> | null) {
  const tier = membershipTier(row?.tier);
  const expiresAt = row?.expires_at ? String(row.expires_at) : "";
  const active = Boolean(tier && expiresAt && new Date(expiresAt).getTime() > Date.now());
  return {
    ok: true,
    active,
    tier: active ? tier : "",
    expiresAt,
    trialUsed: Boolean(row?.trial_used),
    trialAvailable: !Boolean(row?.trial_used) && !active,
    pvpBonusSeconds: active && tier ? MEMBERSHIP_PVP_BONUS[tier] : 0,
    prices: MEMBERSHIP_PRICES,
  };
}

function formatBeijingDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return String(value);
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

async function sendMembershipBill(email: string, detail: {
  tier: MembershipTier;
  months: number;
  price: number;
  orderId: string;
  expiresAt: string;
}) {
  const config = getSmtpConfig();
  const transport = await createSmtpTransport(config);
  const label = MEMBERSHIP_LABELS[detail.tier];
  const purchasedAt = formatBeijingDateTime(new Date());
  const expiresAt = formatBeijingDateTime(detail.expiresAt);
  const html = `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:15px;line-height:1.7;color:#334155;max-width:620px;">
  <h2 style="margin:0 0 6px;color:#1f3b64;">猫球小站会员账单</h2>
  <p style="margin:0 0 18px;color:#64748b;">喵！你的会员已经开通，这是本次账单。</p>
  <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;border-radius:10px;overflow:hidden;">
    <tr style="background:#f8fafc;"><td style="padding:10px 12px;color:#64748b;width:110px;">会员档位</td><td style="padding:10px 12px;font-weight:700;">${label}</td></tr>
    <tr><td style="padding:10px 12px;color:#64748b;">购买时长</td><td style="padding:10px 12px;">${detail.months} 个月</td></tr>
    <tr style="background:#f8fafc;"><td style="padding:10px 12px;color:#64748b;">支付积分</td><td style="padding:10px 12px;font-weight:700;color:#a16207;">${detail.price} 积分</td></tr>
    <tr><td style="padding:10px 12px;color:#64748b;">订单号</td><td style="padding:10px 12px;font-family:ui-monospace,monospace;font-size:12px;">${detail.orderId}</td></tr>
    <tr style="background:#f8fafc;"><td style="padding:10px 12px;color:#64748b;">购买时间</td><td style="padding:10px 12px;">${purchasedAt}</td></tr>
    <tr><td style="padding:10px 12px;color:#64748b;">会员到期</td><td style="padding:10px 12px;font-weight:700;">${expiresAt}</td></tr>
  </table>
  <p style="margin:18px 0 0;color:#64748b;font-size:13px;">积分已在账户中扣除。会员权益在有效期内生效；续费会从当前到期时间继续叠加。</p>
  <p style="margin:8px 0 0;color:#94a3b8;font-size:12px;">此邮件由猫球小站自动发送，请勿直接回复。</p>
</div>`;
  const text = `猫球小站会员账单
会员档位：${label}
购买时长：${detail.months} 个月
支付积分：${detail.price} 积分
订单号：${detail.orderId}
购买时间：${purchasedAt}
会员到期：${expiresAt}
积分已在账户中扣除，续费会从当前到期时间继续叠加。`;
  await transport.sendMail({
    from: config.from,
    to: email,
    subject: `猫球小站会员账单 · ${label}`,
    html,
    text,
  });
}

async function handleMembershipStatus(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
) {
  try {
    const row = await loadMembershipRow(db, email);
    return respond(req, membershipPayload(row));
  } catch (error) {
    if (error instanceof Error && error.message === "MEMBERSHIP_SETUP_REQUIRED") {
      return membershipSetupRequired(req);
    }
    if (isMembershipPermissionError(error)) return membershipGrantRequired(req);
    throw error;
  }
}

async function handleMembershipTrial(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
) {
  try {
    const profile = await loadProfile(email);
    if (!profile) {
      return respond(req, { ok: false, msg: "云端存档尚未建立，请先登录主页并等待同步完成" });
    }
    const { data, error } = await db.rpc("catball_membership_trial_start", {
      p_email: email,
    }).single();
    if (error) throw error;
    const row = data as Record<string, unknown>;
    if (!row.ok) return respond(req, { ok: false, msg: row.msg || "领取试用失败" });
    const trialTier = membershipTier(row.tier);
    const trialExpiresAt = row.expires_at ? String(row.expires_at) : "";
    const latest = await loadProfile(email);
    return respond(req, {
      ...membershipPayload({
        tier: trialTier,
        expires_at: trialExpiresAt,
        trial_used: true,
      }),
      msg: row.msg || "会员试用已到账",
      days: Number(row.days) || 0,
      state: latest ? rowState(latest) : null,
      revision: latest ? Number(latest.revision) : 0,
    });
  } catch (error) {
    if (isMembershipSetupError(error)) return membershipSetupRequired(req);
    if (isMembershipPermissionError(error)) return membershipGrantRequired(req);
    throw error;
  }
}

async function handleMembershipPurchase(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  body: Record<string, unknown>,
) {
  const tier = membershipTier(body.tier);
  const months = membershipMonths(body.months);
  if (!tier || !months) {
    return respond(req, { ok: false, msg: "会员档位或购买时长无效" });
  }

  let data: Record<string, unknown>;
  try {
    const result = await db.rpc("catball_membership_purchase", {
      p_email: email,
      p_tier: tier,
      p_months: months,
    }).single();
    if (result.error) throw result.error;
    data = result.data as Record<string, unknown>;
  } catch (error) {
    if (isMembershipSetupError(error)) return membershipSetupRequired(req);
    if (isMembershipPermissionError(error)) return membershipGrantRequired(req);
    throw error;
  }

  if (!data.ok) return respond(req, { ok: false, msg: data.msg || "会员购买失败" });

  const profile = await loadProfile(email);
  let trialUsed = false;
  try {
    const membership = await loadMembershipRow(db, email);
    trialUsed = Boolean(membership?.trial_used);
  } catch (error) {
    // 购买已经由 security definer RPC 完成；这里读不到会员行只影响 trialUsed 展示，
    // 不能因此让购买响应变成 500。
    if (!isMembershipPermissionError(error)
      && !isMembershipSetupError(error)
      && !(error instanceof Error && error.message === "MEMBERSHIP_SETUP_REQUIRED")) throw error;
    console.warn("购买后读取会员试用标记失败，按未使用处理", error);
  }
  const payload = {
    ...membershipPayload({
      tier,
      expires_at: String(data.expires_at || ""),
      trial_used: trialUsed,
    }),
    msg: data.msg || "会员已开通",
    months,
    price: Number(data.price) || MEMBERSHIP_PRICES[tier][months],
    orderId: String(data.order_id || ""),
    state: profile ? rowState(profile) : null,
    revision: profile ? Number(profile.revision) : 0,
    mailSent: false,
  };

  try {
    await sendMembershipBill(email, {
      tier,
      months,
      price: payload.price,
      orderId: payload.orderId,
      expiresAt: payload.expiresAt,
    });
    payload.mailSent = true;
  } catch (error) {
    console.error("会员账单邮件发送失败", error);
    payload.msg = `${payload.msg}；但账单邮件发送失败，请联系站长补发`;
  }
  return respond(req, payload);
}

// ===================== PVP 联机月度额度 =====================
const PVP_QUOTA_LIMIT_SECONDS = 250;
const PVP_QUOTA_STALE_MS = 90 * 1000;
const PVP_HEARTBEAT_MAX_DELTA_SECONDS = 30;

type PvpLimitInfo = {
  limitSeconds: number;
  baseSeconds: number;
  membershipTier: MembershipTier | null;
  membershipBonusSeconds: number;
};

async function pvpLimitForEmail(
  db: ReturnType<typeof createClient>,
  email: string,
): Promise<PvpLimitInfo> {
  let tier: MembershipTier | null = null;
  try {
    const row = await loadMembershipRow(db, email);
    const expiresAt = row?.expires_at ? new Date(String(row.expires_at)).getTime() : 0;
    const candidate = membershipTier(row?.tier);
    if (candidate && expiresAt > Date.now()) tier = candidate;
  } catch (error) {
    // 会员表还没执行迁移或 service_role 缺少 GRANT 时，
    // 联机额度仍然按基础 250 秒正常工作，不能因为会员加成读取失败阻断整局联机。
    if (isMembershipPermissionError(error)) {
      console.warn("会员表权限未授予，PVP 额度暂按基础值计算", error);
    } else if (!(error instanceof Error && error.message === "MEMBERSHIP_SETUP_REQUIRED")) {
      throw error;
    }
  }
  const bonus = tier ? MEMBERSHIP_PVP_BONUS[tier] : 0;
  return {
    limitSeconds: PVP_QUOTA_LIMIT_SECONDS + bonus,
    baseSeconds: PVP_QUOTA_LIMIT_SECONDS,
    membershipTier: tier,
    membershipBonusSeconds: bonus,
  };
}

function pvpMonthKey(): string {
  // 统一按北京时间计算自然月，避免月初在 UTC 服务器上晚 8 小时重置。
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

function pvpNumber(value: unknown): number {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : 0;
}

function pvpRemaining(used: number, limit: number): number {
  return Math.max(0, limit - used);
}

function pvpActiveElapsedSeconds(row: Record<string, unknown>, cap = PVP_HEARTBEAT_MAX_DELTA_SECONDS): number {
  const base = row.last_heartbeat_at || row.active_started_at;
  if (!base) return 0;
  const elapsed = Math.floor((Date.now() - new Date(String(base)).getTime()) / 1000);
  return Math.max(0, Math.min(Number.isFinite(elapsed) ? elapsed : 0, cap));
}

function pvpPayload(
  row: Record<string, unknown> | null,
  limitInfo: PvpLimitInfo,
  live = false,
) {
  const usedBase = pvpNumber(row?.used_seconds);
  const active = Boolean(row?.active_session);
  const used = usedBase + (active && live ? pvpActiveElapsedSeconds(row) : 0);
  return {
    ok: true,
    month: row ? String(row.month_key) : pvpMonthKey(),
    limitSeconds: limitInfo.limitSeconds,
    baseLimitSeconds: limitInfo.baseSeconds,
    membershipTier: limitInfo.membershipTier || "",
    membershipBonusSeconds: limitInfo.membershipBonusSeconds,
    usedSeconds: used,
    remainingSeconds: pvpRemaining(used, limitInfo.limitSeconds),
    active,
    sessionId: active ? String(row.active_session) : "",
  };
}

function pvpSetupRequired(req: Request): Response {
  return respond(req, {
    ok: false,
    code: "SETUP_REQUIRED",
    msg: "联机额度表尚未初始化，请先在 Supabase SQL Editor 执行 20261219_pvp_quota.sql。",
  });
}

async function loadPvpQuotaRow(db: ReturnType<typeof createClient>, email: string, month: string) {
  const { data, error } = await db.from("catball_pvp_quota")
    .select("email,month_key,used_seconds,active_session,active_started_at,last_heartbeat_at")
    .eq("email", email).eq("month_key", month).maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") throw new Error("PVP_QUOTA_SETUP_REQUIRED");
    throw error;
  }
  return data as Record<string, unknown> | null;
}

async function settlePvpQuotaSession(
  db: ReturnType<typeof createClient>,
  email: string,
  month: string,
  row: Record<string, unknown>,
  cap = PVP_HEARTBEAT_MAX_DELTA_SECONDS,
) {
  const delta = pvpActiveElapsedSeconds(row, cap);
  const used = pvpNumber(row.used_seconds) + delta;
  const { error } = await db.from("catball_pvp_quota").update({
    used_seconds: used,
    active_session: null,
    active_started_at: null,
    last_heartbeat_at: null,
    updated_at: new Date().toISOString(),
  }).eq("email", email).eq("month_key", month).eq("active_session", String(row.active_session));
  if (error) throw error;
  return used;
}

async function handlePvpQuotaStatus(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  limitInfo: PvpLimitInfo,
) {
  const month = pvpMonthKey();
  let row = await loadPvpQuotaRow(db, email, month);
  if (!row) return respond(req, pvpPayload(null, limitInfo));
  if (row.active_session && row.last_heartbeat_at) {
    const age = Date.now() - new Date(String(row.last_heartbeat_at)).getTime();
    if (age > PVP_QUOTA_STALE_MS) {
      const used = await settlePvpQuotaSession(db, email, month, row);
      row = { ...row, used_seconds: used, active_session: null, active_started_at: null, last_heartbeat_at: null };
    }
  }
  return respond(req, pvpPayload(row, limitInfo, Boolean(row.active_session)));
}

async function handlePvpQuotaStart(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  limitInfo: PvpLimitInfo,
) {
  const month = pvpMonthKey();
  let row = await loadPvpQuotaRow(db, email, month);
  if (row?.active_session) {
    const age = row.last_heartbeat_at
      ? Date.now() - new Date(String(row.last_heartbeat_at)).getTime()
      : Number.MAX_SAFE_INTEGER;
    if (age <= PVP_QUOTA_STALE_MS) {
      return respond(req, {
        ...pvpPayload(row, limitInfo),
        ok: false,
        code: "SESSION_ACTIVE",
        msg: "该账号已经有一局联机正在进行，不能重复开始。",
      });
    }
    const used = await settlePvpQuotaSession(db, email, month, row);
    row = { ...row, used_seconds: used, active_session: null, active_started_at: null, last_heartbeat_at: null };
  }
  const used = pvpNumber(row?.used_seconds);
  if (used >= limitInfo.limitSeconds) {
    return respond(req, {
      ok: false,
      code: "QUOTA_EXHAUSTED",
      msg: "本月联机额度已用完，下个月 1 日恢复。",
      month,
      limitSeconds: limitInfo.limitSeconds,
      baseLimitSeconds: limitInfo.baseSeconds,
      membershipTier: limitInfo.membershipTier || "",
      membershipBonusSeconds: limitInfo.membershipBonusSeconds,
      usedSeconds: used,
      remainingSeconds: 0,
    });
  }
  const sessionId = crypto.randomUUID();
  const now = new Date().toISOString();
  const { error } = await db.from("catball_pvp_quota").upsert({
    email,
    month_key: month,
    used_seconds: used,
    active_session: sessionId,
    active_started_at: now,
    last_heartbeat_at: now,
    updated_at: now,
  }, { onConflict: "email,month_key" });
  if (error) throw error;
  return respond(req, {
    ok: true,
    month,
    limitSeconds: limitInfo.limitSeconds,
    baseLimitSeconds: limitInfo.baseSeconds,
    membershipTier: limitInfo.membershipTier || "",
    membershipBonusSeconds: limitInfo.membershipBonusSeconds,
    usedSeconds: used,
    remainingSeconds: pvpRemaining(used, limitInfo.limitSeconds),
    active: true,
    sessionId,
  });
}

async function handlePvpQuotaHeartbeat(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  body: Record<string, unknown>,
  limitInfo: PvpLimitInfo,
) {
  const month = pvpMonthKey();
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const row = await loadPvpQuotaRow(db, email, month);
  if (!row || !sessionId || row.active_session !== sessionId) {
    return respond(req, { ok: false, code: "NO_ACTIVE", msg: "联机会话已结束或不存在。" });
  }
  const delta = pvpActiveElapsedSeconds(row);
  const used = pvpNumber(row.used_seconds) + delta;
  const now = new Date().toISOString();
  const { error } = await db.from("catball_pvp_quota").update({
    used_seconds: used,
    last_heartbeat_at: now,
    updated_at: now,
  }).eq("email", email).eq("month_key", month).eq("active_session", sessionId);
  if (error) throw error;
  return respond(req, {
    ok: true,
    month,
    limitSeconds: limitInfo.limitSeconds,
    baseLimitSeconds: limitInfo.baseSeconds,
    membershipTier: limitInfo.membershipTier || "",
    membershipBonusSeconds: limitInfo.membershipBonusSeconds,
    usedSeconds: used,
    remainingSeconds: pvpRemaining(used, limitInfo.limitSeconds),
    active: true,
    sessionId,
  });
}

async function handlePvpQuotaEnd(
  req: Request,
  db: ReturnType<typeof createClient>,
  email: string,
  body: Record<string, unknown>,
  limitInfo: PvpLimitInfo,
) {
  const month = pvpMonthKey();
  const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
  const row = await loadPvpQuotaRow(db, email, month);
  if (!row || !sessionId || row.active_session !== sessionId) {
    return respond(req, { ...pvpPayload(row, limitInfo, false), ok: true, msg: "会话已结束。" });
  }
  const used = await settlePvpQuotaSession(db, email, month, row);
  return respond(req, {
    ok: true,
    month,
    limitSeconds: limitInfo.limitSeconds,
    baseLimitSeconds: limitInfo.baseSeconds,
    membershipTier: limitInfo.membershipTier || "",
    membershipBonusSeconds: limitInfo.membershipBonusSeconds,
    usedSeconds: used,
    remainingSeconds: pvpRemaining(used, limitInfo.limitSeconds),
    active: false,
    sessionId: "",
  });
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
      if (type === "ping") {
        return respond(req, { ok: true, ping: true, serverTime: new Date().toISOString() });
      }
      const db = await getDb();

      if (type === "send") {
        const email = normalizeEmail(body.email);
        if (!validEmail(email)) {
          if (email === SHARED_USERNAME.toLowerCase()) {
            return respond(req, { ok: false, msg: "共用账户请使用密码登录，不需要验证码" });
          }
          return respond(req, { ok: false, msg: "邮箱格式不正确" });
        }
        const sharedSetting = await getSharedAccountSetting(db);
        if (isSharedEmail(email, sharedSetting)) {
          return respond(req, { ok: false, msg: "共用账户请使用密码登录，不需要验证码" });
        }
        // 同一邮箱 15 分钟内复用同一验证码：重复点击“获取验证码”不会让先前邮件里的码失效，
        // 也避免弱网下“请求超时但邮件其实已发出”后，用户拿到的旧码无法登录。
        const { data: existing, error: existingError } = await db.from("verify_code")
          .select("code,expires_at")
          .eq("email", email)
          .maybeSingle();
        if (existingError) throw existingError;
        const stillValid = existing && existing.expires_at &&
          new Date(existing.expires_at).getTime() > Date.now();
        const code = stillValid && existing.code
          ? String(existing.code)
          : String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
        console.log(`[send] email=${email} reuse=${Boolean(stillValid)}`);
        if (!stillValid) {
          const { error } = await db.from("verify_code").upsert(
            { email, code, expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString() },
            { onConflict: "email" }
          );
          if (error) throw error;
        }
        await sendLoginEmail(email, code);
        return respond(req, { ok: true, msg: "验证码已发送，15 分钟内有效，请查收（垃圾箱也看一下）" });
      }
      if (type === "verify") {
        const email = normalizeEmail(body.email);
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!validEmail(email) || !/^\d{6}$/.test(code)) {
          if (email === SHARED_USERNAME.toLowerCase()) {
            return respond(req, { ok: false, msg: "共用账户请使用密码登录，不需要验证码" });
          }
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
        const [banned, insider] = await Promise.all([
          getBanRecord(db, email),
          getInsiderFlag(db, email),
        ]);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        await db.from("verify_code").delete().eq("email", email);
        return respond(req, {
          ok: true,
          msg: "✅ 验证成功",
          token: await signToken(email),
          email,
          displayEmail: email,
          username: "",
          accountType: "email",
          isAdmin: adminEmails().includes(email),
          insider,
        });
      }
      if (type === "register-username") {
        const username = normalizeUsername(body.username);
        const usernameKey = normalizeUsernameKey(username);
        const password = typeof body.password === "string" ? body.password : "";
        const activationCode = normalizeActivationCode(body.code);
        const sharedSetting = await getSharedAccountSetting(db);
        if (!validUsername(username)) {
          return respond(req, { ok: false, msg: "用户名需为 3~20 个汉字、字母、数字、下划线或短横线，且不能使用保留名。" });
        }
        if (usernameKey === sharedSetting.username.toLowerCase()) {
          return respond(req, { ok: false, msg: "这个用户名是共用账户保留名，请换一个。" });
        }
        if (!validPassword(password)) return respond(req, { ok: false, msg: "密码长度需为 6~72 位。" });
        if (!/^[A-Z2-9]{8}$/.test(activationCode)) {
          return respond(req, { ok: false, msg: "请输入 8 位激活码，例如 AC-XXXX-XXXX。" });
        }
        const { data: existing, error: existingError } = await db.from("catball_username_accounts")
          .select("username_key")
          .eq("username_key", usernameKey)
          .maybeSingle();
        if (existingError) {
          if ((existingError as { code?: string }).code === "42P01") {
            return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "用户名账号功能尚未初始化，请先执行最新数据库迁移。" }, 500);
          }
          throw existingError;
        }
        if (existing) return respond(req, { ok: false, msg: "这个用户名已经被注册。" });
        const passwordHash = await (await getBcrypt()).hash(password, 10);
        const email = await internalUsernameEmail(usernameKey);
        let data: Record<string, unknown>;
        try {
          const result = await db.rpc("catball_username_register", {
            p_username: username,
            p_username_key: usernameKey,
            p_email: email,
            p_password_hash: passwordHash,
            p_code: activationCode,
          }).single();
          if (result.error) throw result.error;
          data = result.data as Record<string, unknown>;
        } catch (error) {
          const code = (error as { code?: string } | null)?.code;
          if (code === "42P01" || code === "42883" || code === "PGRST202") {
            return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "用户名账号功能尚未初始化，请先执行最新数据库迁移。" }, 500);
          }
          throw error;
        }
        if (!data?.ok) return respond(req, { ok: false, msg: String(data?.msg || "注册失败，请检查激活码。") });
        const insider = await getInsiderFlag(db, email);
        return respond(req, {
          ok: true,
          msg: "账号已激活，欢迎来到猫球小站",
          token: await signToken(email),
          email,
          displayEmail: username,
          username,
          accountType: "username",
          isAdmin: false,
          insider,
        });
      }
      if (type === "register") {
        const email = normalizeEmail(body.email);
        const password = typeof body.password === "string" ? body.password : "";
        const sharedSetting = await getSharedAccountSetting(db);
        if (isSharedEmail(email, sharedSetting) || email === sharedSetting.username.toLowerCase()) {
          return respond(req, { ok: false, msg: "共用账户的密码由站长统一维护，不能自行修改" }, 403);
        }
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        if (!validPassword(password)) return respond(req, { ok: false, msg: "密码长度6~72位" });
        const hash = await (await getBcrypt()).hash(password, 10);
        const { error } = await db.from("user_passwords").insert({ email, password_hash: hash });
        if (error) {
          if (error.code === "23505") return respond(req, { ok: false, msg: "该邮箱已注册" });
          throw error;
        }
        return respond(req, { ok: true, msg: "注册成功，可以登录啦" });
      }
      if (type === "login-password") {
        const password = typeof body.password === "string" ? body.password : "";
        const sharedSetting = await getSharedAccountSetting(db);
        const email = resolveSharedLoginId(body.email, sharedSetting);
        const isShared = isSharedEmail(email, sharedSetting);
        if (isShared && !sharedSetting.enabled) {
          return respond(req, {
            ok: false,
            code: "SHARED_DISABLED",
            msg: "共用账户已被站长关闭，请联系站长重新开启",
          }, 403);
        }
        if (!validEmail(email)) return respond(req, { ok: false, msg: "邮箱格式不正确" });
        const { data, error } = await db.from("user_passwords").select("password_hash").eq("email", email).maybeSingle();
        if (error) throw error;
        if (!data) return respond(req, { ok: false, msg: isShared ? "共用账户尚未初始化，请联系站长执行最新数据库迁移" : "该邮箱尚未注册" });
        const ok = await (await getBcrypt()).compare(password, data.password_hash);
        if (!ok) return respond(req, { ok: false, msg: "密码错误" });
        const [banned, insider] = await Promise.all([
          getBanRecord(db, email),
          getInsiderFlag(db, email),
        ]);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        return respond(req, {
          ok: true,
          msg: "登录成功",
          token: await signToken(email),
          email,
          displayEmail: isShared ? sharedSetting.username : email,
          username: isShared ? sharedSetting.username : "",
          accountType: "email",
          isAdmin: adminEmails().includes(email),
          shared: isShared,
          insider,
        });
      }
      if (type === "set-username-password") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        const account = await loadUsernameAccount(db, email);
        if (!account) return respond(req, { ok: false, msg: "当前账号不是无邮箱用户名账号。" });
        const password = typeof body.password === "string" ? body.password : "";
        if (!validPassword(password)) return respond(req, { ok: false, msg: "密码长度需为 6~72 位。" });
        const hash = await (await getBcrypt()).hash(password, 10);
        const { error } = await db.from("user_passwords").update({ password_hash: hash }).eq("email", email);
        if (error) throw error;
        return respond(req, { ok: true, msg: "用户名账号密码已更新" });
      }
      if (type === "login-username") {
        const username = normalizeUsername(body.username);
        const usernameKey = normalizeUsernameKey(username);
        const password = typeof body.password === "string" ? body.password : "";
        if (!validUsername(username)) {
          return respond(req, { ok: false, msg: "用户名或密码错误。" });
        }
        const { data: account, error: accountError } = await db.from("catball_username_accounts")
          .select("username_key,username,email,activated")
          .eq("username_key", usernameKey)
          .maybeSingle();
        if (accountError) {
          if ((accountError as { code?: string }).code === "42P01") {
            return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "用户名账号功能尚未初始化，请先执行最新数据库迁移。" }, 500);
          }
          throw accountError;
        }
        if (!account) return respond(req, { ok: false, msg: "用户名或密码错误。" });
        if (!account.activated) {
          return respond(req, { ok: false, code: "NOT_ACTIVATED", msg: "这个账号还没有激活，请输入绑定邮箱账号给你的激活码。" });
        }
        const email = normalizeEmail(account.email);
        const { data: passwordRow, error: passwordError } = await db.from("user_passwords")
          .select("password_hash")
          .eq("email", email)
          .maybeSingle();
        if (passwordError) throw passwordError;
        if (!passwordRow) return respond(req, { ok: false, msg: "用户名或密码错误。" });
        const passwordOk = await (await getBcrypt()).compare(password, passwordRow.password_hash);
        if (!passwordOk) return respond(req, { ok: false, msg: "用户名或密码错误。" });
        const [banned, insider] = await Promise.all([
          getBanRecord(db, email),
          getInsiderFlag(db, email),
        ]);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        return respond(req, {
          ok: true,
          msg: "登录成功",
          token: await signToken(email),
          email,
          displayEmail: String(account.username || username),
          username: String(account.username || username),
          accountType: "username",
          isAdmin: false,
          insider,
        });
      }
      if (type === "send-reset-code") {
        const email = normalizeEmail(body.email);
        const sharedSetting = await getSharedAccountSetting(db);
        if (isSharedEmail(email, sharedSetting) || email === sharedSetting.username.toLowerCase()) {
          return respond(req, { ok: false, msg: "共用账户的密码由站长统一维护，不能重置" }, 403);
        }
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
        const sharedSetting = await getSharedAccountSetting(db);
        if (isSharedEmail(email, sharedSetting) || email === sharedSetting.username.toLowerCase()) {
          return respond(req, { ok: false, msg: "共用账户的密码由站长统一维护，不能重置" }, 403);
        }
        if (!validEmail(email) || !/^\d{6}$/.test(code)) return respond(req, { ok: false, msg: "邮箱或验证码格式错误" });
        if (!validPassword(newPw)) return respond(req, { ok: false, msg: "新密码长度6~72位" });
        const banned = await getBanRecord(db, email);
        if (banned) return bannedResponse(req, String(banned.reason || ""));
        const { data, error } = await db.from("password_reset").select("code,expires_at").eq("email", email).maybeSingle();
        if (error) throw error;
        if (!data || new Date(data.expires_at).getTime() <= Date.now()) return respond(req, { ok: false, msg: "重置码不存在或已过期" });
        if (String(data.code) !== code) return respond(req, { ok: false, msg: "重置验证码错误" });
        const hash = await (await getBcrypt()).hash(newPw,10);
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
        let operator: string;
        try {
          operator = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "生成礼品码需要站长登录");
        }
        if (!adminEmails().includes(operator)) {
          return respond(req, { ok: false, code: "FORBIDDEN", msg: "只有站长账户可以生成礼品码" }, 403);
        }
        const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
        const giftTier = membershipTier(body.membershipTier);
        const legacyMonths = membershipMonths(body.membershipMonths);
        const giftDays = membershipDays(body.membershipDays)
          ?? (legacyMonths ? legacyMonths * 30 : null);
        const points = Number(body.points);
        if (!/^[A-Z0-9_-]{4,64}$/.test(code)) {
          return respond(req, { ok: false, msg: "礼品码格式无效" });
        }
        if (giftTier) {
          if (!giftDays) return respond(req, { ok: false, msg: "会员礼品卡天数必须是 1~730 天" });
          const { error } = await db.from("gift_codes").insert({
            code,
            points: 1,
            membership_tier: giftTier,
            membership_days: giftDays,
            membership_months: null,
            max_uses: 1,
            require_login: true,
          });
          if (error) {
            if (error.code === "23505") return respond(req, { ok: false, msg: "礼品码重复，请重新生成" });
            throw error;
          }
          return respond(req, {
            ok: true,
            msg: "会员礼品码已生成",
            code,
            membershipTier: giftTier,
            membershipDays: giftDays,
          });
        }
        if (!Number.isSafeInteger(points) || points < 15 || points > 40) {
          return respond(req, { ok: false, msg: "礼品码或积分档位无效" });
        }
        const { error } = await db.from("gift_codes").insert({ code, points });
        if (error) {
          if (error.code === "23505") return respond(req, { ok: false, msg: "礼品码重复，请重新生成" });
          throw error;
        }
        return respond(req, { ok: true, msg: "礼品码已生成", code, points });
      }
      if (type === "shared-gift-claim") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "请先登录共用账户");
        }
        return await handleSharedGiftClaim(req, db, email, body);
      }
      if (type === "activation-code-status") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        const sharedSetting = await getSharedAccountSetting(db);
        const isShared = isSharedEmail(email, sharedSetting);
        const usernameAccount = await loadUsernameAccount(db, email);
        if (isShared || usernameAccount) {
          return respond(req, {
            ok: true,
            eligible: false,
            reason: isShared ? "SHARED_ACCOUNT" : "USERNAME_ACCOUNT",
            msg: isShared
              ? "共用账户不能生成激活码。"
              : "无邮箱用户名账号没有绑定邮箱，不能生成激活码；激活码需要由绑定邮箱的账号生成。",
          });
        }
        const isAdmin = adminEmails().includes(email);
        const isMember = await activeMembershipEmail(db, email);
        const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        const { count, error: countError } = await db.from("catball_activation_codes")
          .select("id", { count: "exact", head: true })
          .eq("issuer_email", email)
          .gte("created_at", since);
        if (countError) {
          if ((countError as { code?: string }).code === "42P01") {
            return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "激活码功能尚未初始化，请先执行最新数据库迁移。" }, 500);
          }
          throw countError;
        }
        const used = Number(count) || 0;
        const { data: activeCodes, error: codesError } = await db.from("catball_activation_codes")
          .select("code,expires_at,created_at")
          .eq("issuer_email", email)
          .is("used_at", null)
          .gt("expires_at", new Date().toISOString())
          .order("created_at", { ascending: false })
          .limit(20);
        if (codesError) throw codesError;
        let oldestCreatedAt = "";
        const limit = isAdmin ? -1 : (isMember ? 5 : 1);
        if (!isAdmin && limit - used <= 0) {
          const { data: oldest } = await db.from("catball_activation_codes")
            .select("created_at")
            .eq("issuer_email", email)
            .gte("created_at", since)
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();
          oldestCreatedAt = oldest?.created_at ? String(oldest.created_at) : "";
        }
        return respond(req, {
          ...activationCodeStatusPayload(
            email,
            isAdmin,
            isMember,
            used,
            (activeCodes || []).map((row: Record<string, unknown>) => ({
              code: String(row.code || ""),
              displayCode: displayActivationCode(String(row.code || "")),
              expiresAt: String(row.expires_at || ""),
              createdAt: String(row.created_at || ""),
            })),
            oldestCreatedAt,
          ),
        });
      }
      if (type === "activation-code-issue") {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
        const sharedSetting = await getSharedAccountSetting(db);
        if (isSharedEmail(email, sharedSetting)) {
          return respond(req, { ok: false, code: "SHARED_ACCOUNT", msg: "共用账户不能生成激活码。" }, 403);
        }
        const usernameAccount = await loadUsernameAccount(db, email);
        if (usernameAccount) {
          return respond(req, {
            ok: false,
            code: "USERNAME_ACCOUNT",
            msg: "无邮箱用户名账号没有绑定邮箱，不能生成激活码；激活码需要由绑定邮箱的账号生成。",
          }, 403);
        }
        const isAdmin = adminEmails().includes(email);
        const isMember = await activeMembershipEmail(db, email);
        const profile = await loadProfile(email);
        const issuerName = String(profile?.nickname || profile?.pet_name || email).slice(0, 80);
        const code = makeActivationCode();
        let data: Record<string, unknown>;
        try {
          const result = await db.rpc("catball_activation_code_issue", {
            p_email: email,
            p_code: code,
            p_is_admin: isAdmin,
            p_is_member: isMember,
            p_issuer_name: issuerName,
          }).single();
          if (result.error) throw result.error;
          data = result.data as Record<string, unknown>;
        } catch (error) {
          const errorCode = (error as { code?: string } | null)?.code;
          if (errorCode === "42P01" || errorCode === "42883" || errorCode === "PGRST202") {
            return respond(req, { ok: false, code: "SETUP_REQUIRED", msg: "激活码功能尚未初始化，请先执行最新数据库迁移。" }, 500);
          }
          throw error;
        }
        if (!data?.ok) {
          return respond(req, {
            ok: false,
            code: "ACTIVATION_ISSUE_FAILED",
            msg: String(data?.msg || "激活码生成失败，请稍后重试。"),
            limit: Number(data?.limit_count) || 0,
            used: Number(data?.used_count) || 0,
            remaining: Number(data?.remaining_count) || 0,
            unlimited: Boolean(data?.unlimited),
          });
        }
        return respond(req, {
          ok: true,
          msg: "激活码已生成，把它发给要注册无邮箱账号的人即可",
          code: String(data.code || ""),
          displayCode: displayActivationCode(String(data.code || "")),
          expiresAt: String(data.expires_at || ""),
          limit: Number(data.limit_count) || (isAdmin ? -1 : (isMember ? 5 : 1)),
          used: Number(data.used_count) || 0,
          remaining: Number(data.remaining_count) || 0,
          unlimited: Boolean(data.unlimited),
          member: isMember,
          isAdmin,
        });
      }
      if (type === "check-token") {
        try {
          const email = await authenticate(body.token);
          const [sharedSetting, insider, usernameAccount] = await Promise.all([
            getSharedAccountSetting(db),
            getInsiderFlag(db, email),
            loadUsernameAccount(db, email),
          ]);
          const isShared = isSharedEmail(email, sharedSetting);
          return respond(req, {
            ok: true,
            msg: "身份有效",
            email,
            displayEmail: isShared ? sharedSetting.username : (usernameAccount ? String(usernameAccount.username || "") : email),
            username: isShared ? sharedSetting.username : (usernameAccount ? String(usernameAccount.username || "") : ""),
            accountType: usernameAccount ? "username" : "email",
            isAdmin: adminEmails().includes(email),
            shared: isShared,
            insider,
          });
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录");
        }
      }
      if (["membership-status", "membership-trial", "membership-purchase"].includes(String(type))) {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录后才能使用猫球会员");
        }
        if (type === "membership-status") return await handleMembershipStatus(req, db, email);
        if (type === "membership-trial") return await handleMembershipTrial(req, db, email);
        return await handleMembershipPurchase(req, db, email, body);
      }
      if (["pvp-quota-status", "pvp-quota-start", "pvp-quota-heartbeat", "pvp-quota-end"].includes(String(type))) {
        let email: string;
        try {
          email = await authenticate(body.token);
        } catch (error) {
          return authFailure(req, error, "登录已过期，请重新登录后再使用联机额度");
        }
        try {
          const limitInfo = await pvpLimitForEmail(db, email);
          if (type === "pvp-quota-status") return await handlePvpQuotaStatus(req, db, email, limitInfo);
          if (type === "pvp-quota-start") return await handlePvpQuotaStart(req, db, email, limitInfo);
          if (type === "pvp-quota-heartbeat") return await handlePvpQuotaHeartbeat(req, db, email, body, limitInfo);
          return await handlePvpQuotaEnd(req, db, email, body, limitInfo);
        } catch (error) {
          if (error instanceof Error && error.message === "PVP_QUOTA_SETUP_REQUIRED") return pvpSetupRequired(req);
          throw error;
        }
      }
      if (["load", "sync", "purchase-dlc", "redeem", "logout", "preview-load", "preview-sync", "preview-lottery-state", "preview-lottery-buy", "main-lottery-state", "main-lottery-buy"].includes(String(type))) {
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
        if (type === "purchase-dlc") return await handlePurchaseDlc(req, email, body);
        if (type === "preview-load") return await handlePreviewLoad(req, email);
        if (type === "preview-sync") return await handlePreviewSync(req, email, body);
        if (type === "preview-lottery-state") return await handlePreviewLotteryState(req, email);
        if (type === "preview-lottery-buy") return await handlePreviewLotteryBuy(req, email, body);
        if (type === "main-lottery-state") return await handleMainLotteryState(req, email);
        if (type === "main-lottery-buy") return await handleMainLotteryBuy(req, email, body);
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
      return respond(req, {
        ok: false,
        msg: error instanceof Error
          ? error.message
          : ((error as { message?: string } | null)?.message || "服务器暂时不可用"),
      }, 500);
    }
  }
}
