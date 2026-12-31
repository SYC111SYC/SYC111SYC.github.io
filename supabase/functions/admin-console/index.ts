import { createClient } from "jsr:@supabase/supabase-js@2";
import nodemailer from "npm:nodemailer";
import { marked } from "npm:marked@12.0.2";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function adminEmails(): string[] {
  const raw = Deno.env.get("CATBALL_ADMIN_EMAILS") || "syc0705@outlook.com";
  return raw.split(",").map(normalizeEmail).filter(validEmail);
}

function respond(body: Record<string, unknown>, status = 200): Response {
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

async function getSmtpTransport() {
  const host = Deno.env.get("SMTP_HOST");
  const port = Number(Deno.env.get("SMTP_PORT"));
  const user = Deno.env.get("SMTP_USER");
  const pass = Deno.env.get("SMTP_PASS");
  if (!host || !port || !user || !pass) throw new Error("SMTP 环境变量缺失");
  return nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
  });
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function getSigningKey(): Promise<CryptoKey> {
  const secret = Deno.env.get("CATBALL_JWT_SECRET") || Deno.env.get("SUPABASE_JWT_SECRET");
  if (!secret || secret.length < 32) throw new Error("CATBALL_JWT_SECRET 配置不足32位");
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

async function authenticate(token: unknown): Promise<string> {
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
    if (payload.purpose) throw new Error("UNAUTHORIZED");
    const email = normalizeEmail(payload.sub || payload.email);
    if (!validEmail(email)) throw new Error("UNAUTHORIZED");
    return email;
  } catch {
    throw new Error("UNAUTHORIZED");
  }
}

function markdownToPlainText(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => code)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^[\s]*#{1,6}\s+/gm, "")
    .replace(/^[\s]*>\s?/gm, "")
    .replace(/[*_~`]/g, "")
    .replace(/^[\s]*[-+]\s+/gm, "· ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeMarkdown(markdown: string): string {
  // 兼容“** 测试 **”这种星号内侧带空格的写法：Markdown 标准不会把它识别成粗体
  return markdown
    .replace(/\*\*[ \t]+([^*\n]+?)[ \t]+\*\*/g, "**$1**")
    .replace(/\*\*[ \t]+([^*\n]+?)\*\*/g, "**$1**")
    .replace(/\*\*([^*\n]+?)[ \t]+\*\*/g, "**$1**")
    .replace(/__[ \t]+([^_\n]+?)[ \t]+__/g, "__$1__")
    .replace(/__[ \t]+([^_\n]+?)__/g, "__$1__")
    .replace(/__([^_\n]+?)[ \t]+__/g, "__$1__");
}

function renderAdminMail(markdown: string): { html: string; text: string } {
  const normalized = normalizeMarkdown(markdown);
  const body = marked.parse(normalized, { gfm: true, breaks: true }) as string;
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#f8fafc;">
<div style="font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:680px;margin:0 auto;padding:28px 18px;color:#0f172a;">
  <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(15,23,42,.06);">
    <div style="padding:22px 26px;background:linear-gradient(135deg,#eff6ff,#f5f3ff);border-bottom:1px solid #e2e8f0;">
      <div style="font-size:20px;font-weight:800;color:#1d4ed8;">喵！猫球来信！</div>
      <div style="margin-top:5px;font-size:13px;color:#64748b;">来自猫球小站站长</div>
    </div>
    <div style="padding:24px 26px;font-size:16px;line-height:1.75;color:#1e293b;">
      <style>
        .admin-md h1{font-size:24px;line-height:1.3;margin:18px 0 10px;color:#0f172a}
        .admin-md h2{font-size:20px;line-height:1.35;margin:18px 0 9px;color:#0f172a}
        .admin-md h3{font-size:17px;margin:16px 0 8px;color:#1e293b}
        .admin-md p{margin:0 0 13px}
        .admin-md ul,.admin-md ol{padding-left:24px;margin:0 0 13px}
        .admin-md li{margin:4px 0}
        .admin-md a{color:#2563eb}
        .admin-md code{background:#f1f5f9;border-radius:5px;padding:2px 5px;font-size:14px}
        .admin-md pre{background:#0f172a;color:#e2e8f0;border-radius:10px;padding:14px 16px;overflow:auto;font-size:14px;line-height:1.6}
        .admin-md pre code{background:none;color:inherit;padding:0}
        .admin-md blockquote{border-left:4px solid #bfdbfe;margin:0 0 13px;padding:8px 14px;background:#f8fafc;color:#475569}
        .admin-md hr{border:0;border-top:1px solid #e2e8f0;margin:20px 0}
        .admin-md img{max-width:100%;border-radius:10px}
      </style>
      <div class="admin-md">${body}</div>
    </div>
    <div style="padding:16px 26px;border-top:1px solid #e2e8f0;background:#fafafa;font-size:12px;color:#64748b;">
      这封邮件由猫球小站后台发送。若非本人订阅，请忽略本邮件喵~
    </div>
  </div>
</div>
</body></html>`;
  return { html, text: markdownToPlainText(normalized) };
}

async function listAllEmails(db: ReturnType<typeof createClient>): Promise<string[]> {
  const [{ data: profiles, error: profileError }, { data: users, error: userError }] =
    await Promise.all([
      db.from("catball_profiles").select("email"),
      db.from("user_passwords").select("email"),
    ]);
  if (profileError) throw profileError;
  if (userError) throw userError;
  const set = new Set<string>();
  for (const row of [...(profiles || []), ...(users || [])]) {
    const email = normalizeEmail((row as Record<string, unknown>).email);
    if (validEmail(email)) set.add(email);
  }
  return Array.from(set);
}

async function handleUsers(adminEmail: string) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以查看用户列表" }, 403);
  }
  const db = await getDb();
  const profileColumns = "email,pet_name,points,food,inventory,revision,updated_at,is_insider,insider_at,is_shared";
  let profileResult = await db.from("catball_profiles")
    .select(profileColumns)
    .order("updated_at", { ascending: false })
    .limit(5000);
  // 迁移还没执行时仍然显示用户列表，只是没有 Insider 字段
  if (profileResult.error && (profileResult.error as { code?: string }).code === "42703") {
    profileResult = await db.from("catball_profiles")
      .select("email,pet_name,points,food,inventory,revision,updated_at")
      .order("updated_at", { ascending: false })
      .limit(5000);
  }
  const [userResult, banResult] =
    await Promise.all([
      db.from("user_passwords").select("email").limit(5000),
      db.from("catball_bans")
        .select("email,reason,banned_at,banned_by")
        .order("banned_at", { ascending: false })
        .limit(5000),
    ]);
  const { data: profiles, error: profileError } = profileResult;
  const { data: users, error: userError } = userResult;
  const { data: bans, error: banError } = banResult;
  if (profileError) throw profileError;
  if (userError) throw userError;
  // 迁移 SQL 还没执行时，后台仍可查看用户，只是不会显示封号状态
  if (banError && (banError as { code?: string }).code !== "42P01") throw banError;

  const profileMap = new Map<string, Record<string, unknown>>();
  for (const row of profiles || []) {
    const item = row as Record<string, unknown>;
    const email = normalizeEmail(item.email);
    if (validEmail(email)) profileMap.set(email, item);
  }
  const userEmailSet = new Set<string>();
  for (const row of users || []) {
    const email = normalizeEmail((row as Record<string, unknown>).email);
    if (validEmail(email)) userEmailSet.add(email);
  }
  const emailSet = new Set<string>([...profileMap.keys(), ...userEmailSet]);
  const banMap = new Map<string, Record<string, unknown>>();
  for (const row of bans || []) {
    const item = row as Record<string, unknown>;
    const email = normalizeEmail(item.email);
    if (validEmail(email)) banMap.set(email, item);
  }

  const rows = Array.from(emailSet).map((email) => {
    const p = profileMap.get(email);
    const inventory = p && p.inventory && typeof p.inventory === "object"
      ? Object.keys(p.inventory as Record<string, unknown>).length
      : 0;
    return {
      email,
      admin: adminEmails().includes(email),
      registered: userEmailSet.has(email),
      petName: p ? String(p.pet_name || "猫球") : "",
      points: p ? Number(p.points || 0) : 0,
      food: p ? Number(p.food || 0) : 0,
      inventoryCount: inventory,
      revision: p ? Number(p.revision || 0) : null,
      updatedAt: p ? p.updated_at || null : null,
      banned: banMap.has(email),
      banReason: banMap.has(email) ? String(banMap.get(email)?.reason || "") : "",
      bannedAt: banMap.has(email) ? banMap.get(email)?.banned_at || null : null,
      insider: p ? Boolean(p.is_insider) : false,
      insiderAt: p ? p.insider_at || null : null,
      shared: p ? Boolean(p.is_shared) : false,
    };
  }).sort((a, b) => {
    if (a.admin !== b.admin) return a.admin ? -1 : 1;
    return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
  });

  return respond({ ok: true, users: rows, count: rows.length });
}

async function handleAccountAction(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以管理账号" }, 403);
  }

  const action = String(body.action || "");
  if (!["ban", "unban", "fine"].includes(action)) {
    return respond({ ok: false, msg: "不支持的账号操作" }, 400);
  }
  const rawList = Array.isArray(body.emails) ? body.emails : [body.email];
  const emails = Array.from(new Set(rawList.map(normalizeEmail).filter(validEmail))).slice(0, 50);
  if (!emails.length) return respond({ ok: false, msg: "没有可操作的账号" }, 400);

  const reason = (typeof body.reason === "string" ? body.reason.trim() : "").slice(0, 120);
  const amount = Number(body.amount);
  if (action === "fine" && (!Number.isSafeInteger(amount) || amount < 1 || amount > 1000000000)) {
    return respond({ ok: false, msg: "罚款积分必须是 1~1000000000 的整数" }, 400);
  }

  const db = await getDb();
  const results: Array<Record<string, unknown>> = [];
  const admins = adminEmails();

  for (const email of emails) {
    if (admins.includes(email)) {
      results.push({ email, ok: false, msg: "不能对站长账号执行封禁或罚款" });
      continue;
    }

    try {
      if (action === "fine") {
        const { data, error } = await db.rpc("catball_admin_fine", {
          p_email: email,
          p_amount: amount,
          p_reason: reason,
          p_actor: adminEmail,
        });
        if (error) {
          const code = (error as { code?: string }).code || "";
          const msg = code === "PGRST202" || code === "42883"
            ? "罚款函数还没安装，请先执行 20261214_admin_ban_fine.sql"
            : error.message;
          results.push({ email, ok: false, msg });
          continue;
        }
        const row = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
        results.push({
          email,
          ok: Boolean(row?.ok),
          msg: String(row?.msg || "操作完成"),
          points: row ? Number(row.remaining || 0) : null,
          deducted: row ? Number(row.deducted || 0) : 0,
        });
        continue;
      }

      if (action === "ban") {
        const { error } = await db.from("catball_bans").upsert({
          email,
          reason,
          banned_at: new Date().toISOString(),
          banned_by: adminEmail,
        }, { onConflict: "email" });
        if (error) {
          const code = (error as { code?: string }).code || "";
          results.push({
            email,
            ok: false,
            msg: code === "42P01" ? "封号表还没安装，请先执行 20261214_admin_ban_fine.sql" : error.message,
          });
          continue;
        }
        const { error: auditError } = await db.from("catball_admin_actions").insert({
          actor: adminEmail, action: "ban", target_email: email, amount: 0, reason,
        });
        if (auditError && (auditError as { code?: string }).code !== "42P01") {
          console.warn("admin ban audit failed", email, auditError.message);
        }
        results.push({ email, ok: true, msg: reason ? `已封禁：${reason}` : "已封禁" });
        continue;
      }

      const { error } = await db.from("catball_bans").delete().eq("email", email);
      if (error) {
        const code = (error as { code?: string }).code || "";
        results.push({
          email,
          ok: false,
          msg: code === "42P01" ? "封号表还没安装，请先执行 20261214_admin_ban_fine.sql" : error.message,
        });
        continue;
      }
      const { error: auditError } = await db.from("catball_admin_actions").insert({
        actor: adminEmail, action: "unban", target_email: email, amount: 0, reason,
      });
      if (auditError && (auditError as { code?: string }).code !== "42P01") {
        console.warn("admin unban audit failed", email, auditError.message);
      }
      results.push({ email, ok: true, msg: "已解除封禁" });
    } catch (error) {
      results.push({ email, ok: false, msg: error instanceof Error ? error.message : "操作失败" });
    }
  }

  const successCount = results.filter(item => item.ok).length;
  const failCount = results.length - successCount;
  return respond({
    ok: successCount > 0,
    msg: `操作完成：成功 ${successCount} 个，失败 ${failCount} 个`,
    successCount,
    failCount,
    results,
  });
}

async function handleSend(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以发送邮件" }, 403);
  }
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const markdown = typeof body.markdown === "string" ? body.markdown.trim() : "";
  if (!subject || subject.length > 120) {
    return respond({ ok: false, msg: "邮件标题长度需在 1~120 字之间" });
  }
  if (!markdown || markdown.length > 20000) {
    return respond({ ok: false, msg: "邮件正文长度需在 1~20000 字之间" });
  }

  const db = await getDb();
  let recipients: string[] = [];
  if (body.all === true) {
    recipients = await listAllEmails(db);
  } else if (Array.isArray(body.recipients)) {
    recipients = body.recipients.map(normalizeEmail).filter(validEmail);
  }
  recipients = Array.from(new Set(recipients));
  if (!recipients.length) return respond({ ok: false, msg: "没有可发送的收件人" });
  if (recipients.length > 50) {
    return respond({ ok: false, msg: "单次最多发送 50 人，请分批发送" }, 400);
  }

  const { html, text } = renderAdminMail(markdown);
  const transport = await getSmtpTransport();
  const from = Deno.env.get("SMTP_FROM") || Deno.env.get("SMTP_USER")!;
  const succeeded: string[] = [];
  const failed: Array<{ email: string; reason: string }> = [];
  let cursor = 0;

  async function worker() {
    while (cursor < recipients.length) {
      const email = recipients[cursor++];
      try {
        await transport.sendMail({ from, to: email, subject, html, text });
        succeeded.push(email);
      } catch (error) {
        const smtpError = error as {
          message?: string;
          code?: string;
          command?: string;
          responseCode?: number;
          response?: string;
        };
        const reason = [
          smtpError.responseCode ? `SMTP ${smtpError.responseCode}` : "",
          smtpError.code || "",
          smtpError.command ? `命令 ${smtpError.command}` : "",
          smtpError.response || "",
          smtpError.message || "",
        ].filter(Boolean).join(" | ") || "发送失败";
        console.error("admin-send-mail failed", email, reason);
        failed.push({ email, reason });
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, recipients.length) }, () => worker()),
  );

  return respond({
    ok: succeeded.length > 0,
    msg: failed.length
      ? `发送完成：成功 ${succeeded.length} 人，失败 ${failed.length} 人`
      : `发送完成：成功 ${succeeded.length} 人`,
    successCount: succeeded.length,
    failCount: failed.length,
    failed,
  });
}

const STORE_DEFAULT_ITEMS = [
  {
    id: "catball-fight",
    type: "game",
    title: "Catball Fight",
    price: 950,
    description: "随机武器、宠物、职业与装备；支持人机对战、本地双人分屏和大战场组队。许可证绑定猫球小站账号。",
  },
  {
    id: "catball-chess",
    type: "game",
    title: "猫球象棋",
    price: 0,
    description: "和猫球 AI 下一盘完整国际象棋，支持多档难度、积分奖励和棋谱回看。免费网页版，打开即玩。",
  },
  {
    id: "catball-arena",
    type: "game",
    title: "猫球对决",
    price: 0,
    description: "猫球竞技场的网页版入口：人机对战、本地双人、大战场和多种模式。免费网页版，打开即玩。",
  },
  {
    id: "next-catball-game",
    type: "game",
    title: "下一款猫球游戏",
    price: null,
    description: "更多猫球宇宙作品正在制作。上架后会出现在这里，也会进入已购买玩家的已入库列表。",
  },
  {
    id: "catball-fight-wenyan",
    type: "dlc",
    title: "文言语言包",
    price: 30,
    description: "384 条界面文案的文言译本，覆盖主菜单、账号、战斗 HUD、结算、暂停、职业、宠物、装备，以及 CS 反恐行动模式的炸弹、包点、观战、回合结算等全部文案；静态源码审计覆盖率为 100%。不修改游戏本体，安装后可在语言下拉框随时切回简体中文。",
  },
  {
    id: "catball-fight-cs",
    type: "dlc",
    title: "反恐行动 · CS 模式",
    price: 180,
    description: "3V3 反恐行动：124×124 工业大地图、A/B 包点、C4 安放/拆除、四档 AI；100 血两枪击倒、有限弹匣、R 换弹、尸体拾取弹药、死亡观战到回合结束。Windows 桌面版 .pck，安装到 CatballFight.exe 同目录 dlc 文件夹。",
  },
];

function normalizeStoreDiscount(value: unknown) {
  const source = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const type = source.type === "amount" ? "amount" : "percent";
  const rawValue = Number(source.value);
  const valueNumber = Number.isFinite(rawValue) ? Math.max(0, Math.trunc(rawValue)) : 0;
  const rawStart = Number(source.startAt);
  const rawEnd = Number(source.endAt);
  return {
    enabled: source.enabled === true,
    type,
    value: valueNumber,
    startAt: Number.isFinite(rawStart) && rawStart > 0 ? Math.trunc(rawStart) : 0,
    endAt: Number.isFinite(rawEnd) && rawEnd > 0 ? Math.trunc(rawEnd) : 0,
  };
}

function storeDefaultItems() {
  return STORE_DEFAULT_ITEMS.map((item) => ({
    ...item,
    hidden: false,
    discount: normalizeStoreDiscount({ enabled: false }),
  }));
}

function sanitizeStoreItem(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("商品配置格式不正确");
  const raw = value as Record<string, unknown>;
  const id = String(raw.id || "").trim();
  const definition = STORE_DEFAULT_ITEMS.find((item) => item.id === id);
  if (!definition) throw new Error(`未知商品：${id || "（空）"}`);

  const title = String(raw.title ?? definition.title).trim().slice(0, 80) || definition.title;
  const description = String(raw.description ?? definition.description).trim().slice(0, 800);
  let price: number | null = definition.price;
  if (raw.price === null) {
    price = null;
  } else if (raw.price !== undefined && raw.price !== "") {
    const number = Number(raw.price);
    if (!Number.isFinite(number) || number < 0 || number > 1000000000 || !Number.isInteger(number)) {
      throw new Error(`${definition.title} 的售价必须是 0~1000000000 的整数`);
    }
    price = number;
  }

  const discount = normalizeStoreDiscount(raw.discount);
  if (discount.enabled) {
    if (discount.type === "percent" && (discount.value < 1 || discount.value > 100)) {
      throw new Error(`${definition.title} 的百分比折扣必须在 1~100 之间`);
    }
    if (discount.type === "amount" && discount.value < 1) {
      throw new Error(`${definition.title} 的积分折扣必须大于 0`);
    }
    if (discount.startAt && discount.endAt && discount.endAt <= discount.startAt) {
      throw new Error(`${definition.title} 的折扣结束时间必须晚于开始时间`);
    }
  }

  return {
    id,
    type: definition.type,
    title,
    price,
    description,
    hidden: raw.hidden === true,
    discount,
  };
}

async function readStoreSettings() {
  const db = await getDb();
  const { data, error } = await db.from("catball_site_settings")
    .select("value,updated_at")
    .eq("key", "store_catalog")
    .maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") {
      return { items: storeDefaultItems(), updatedAt: null, setupRequired: true, savedIds: [] };
    }
    throw error;
  }
  const value = data?.value && typeof data.value === "object"
    ? data.value as Record<string, unknown>
    : {};
  const rawItems = Array.isArray(value.items)
    ? value.items
    : value.items && typeof value.items === "object"
      ? Object.values(value.items as Record<string, unknown>)
      : [];
  const saved = new Map<string, Record<string, unknown>>();
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const id = String((item as Record<string, unknown>).id || "");
    if (id) saved.set(id, item as Record<string, unknown>);
  }
  const items = storeDefaultItems().map((definition) => {
    const override = saved.get(definition.id);
    if (!override) return definition;
    try {
      return sanitizeStoreItem({ ...definition, ...override, id: definition.id });
    } catch {
      return definition;
    }
  });
  return { items, updatedAt: data?.updated_at || null, setupRequired: false, savedIds: Array.from(saved.keys()) };
}

async function handleStoreCatalog() {
  try {
    const state = await readStoreSettings();
    return respond({
      ok: true,
      setupRequired: state.setupRequired,
      updatedAt: state.updatedAt,
      items: state.items.filter((item) => state.savedIds.includes(item.id)),
    });
  } catch (error) {
    console.error("store-catalog failed", error);
    return respond({ ok: false, msg: "商店配置读取失败，暂时使用本地默认数据" }, 500);
  }
}

async function handleStoreConfig(adminEmail: string) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以管理游戏商店" }, 403);
  }
  try {
    const state = await readStoreSettings();
    return respond({
      ok: true,
      setupRequired: state.setupRequired,
      updatedAt: state.updatedAt,
      items: state.items,
    });
  } catch (error) {
    console.error("admin-store-config failed", error);
    return respond({ ok: false, msg: "商店配置读取失败，请先确认数据库已初始化" }, 500);
  }
}

async function handleStoreSave(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以修改游戏商店" }, 403);
  }
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) return respond({ ok: false, msg: "没有收到要保存的商品配置" }, 400);
  let items;
  try {
    items = rawItems.map((item) => sanitizeStoreItem(item));
  } catch (error) {
    return respond({ ok: false, msg: error instanceof Error ? error.message : "商品配置校验失败" }, 400);
  }
  const db = await getDb();
  const updatedAt = new Date().toISOString();
  const { error } = await db.from("catball_site_settings").upsert({
    key: "store_catalog",
    value: { version: 1, items, updatedAt },
    updated_at: updatedAt,
    updated_by: adminEmail,
  }, { onConflict: "key" });
  if (error) {
    if ((error as { code?: string }).code === "42P01") {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行站点设置数据库迁移" }, 500);
    }
    throw error;
  }
  return respond({
    ok: true,
    msg: "游戏商店设置已保存，刷新商店页面即可看到效果",
    updatedAt,
    items,
  });
}

function isMissingInsiderTable(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703" || code === "PGRST202";
}

async function handleInsiderOverview(adminEmail: string) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以查看 Insider 申请" }, 403);
  }
  const db = await getDb();
  const [applicationResult, settingResult, insiderResult] = await Promise.all([
    db.from("catball_insider_applications")
      .select("id,email,message,status,created_at,reviewed_at,review_note")
      .order("created_at", { ascending: false })
      .limit(200),
    db.from("catball_site_settings")
      .select("value,updated_at")
      .eq("key", "insider_preview")
      .maybeSingle(),
    db.from("catball_profiles")
      .select("email", { count: "exact", head: true })
      .eq("is_insider", true),
  ]);
  if (applicationResult.error) {
    if (isMissingInsiderTable(applicationResult.error)) {
      return respond({ ok: true, setupRequired: true, enabled: false, applications: [], pendingCount: 0, insiderCount: 0 });
    }
    throw applicationResult.error;
  }
  if (settingResult.error && !isMissingInsiderTable(settingResult.error)) throw settingResult.error;
  if (insiderResult.error && !isMissingInsiderTable(insiderResult.error)) throw insiderResult.error;
  const settingMissing = Boolean(settingResult.error && isMissingInsiderTable(settingResult.error));
  const applications = (applicationResult.data || []).map((row) => {
    const item = row as Record<string, unknown>;
    return {
      id: String(item.id || ""),
      email: normalizeEmail(item.email),
      message: String(item.message || ""),
      status: String(item.status || "pending"),
      createdAt: item.created_at || null,
      reviewedAt: item.reviewed_at || null,
      reviewNote: String(item.review_note || ""),
    };
  });
  const value = settingResult.data?.value;
  const enabled = Boolean(value && typeof value === "object" && (value as { enabled?: unknown }).enabled === true);
  return respond({
    ok: true,
    setupRequired: settingMissing,
    enabled,
    settingUpdatedAt: settingResult.data?.updated_at || null,
    applications,
    pendingCount: applications.filter((item) => item.status === "pending").length,
    insiderCount: insiderResult.count || 0,
  });
}

async function handleInsiderReview(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以审核 Insider 申请" }, 403);
  }
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const decision = body.decision === "approve" ? "approve" : body.decision === "reject" ? "reject" : "";
  const note = typeof body.note === "string" ? body.note.trim().slice(0, 200) : "";
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return respond({ ok: false, msg: "申请 ID 不正确，请刷新后重试" }, 400);
  }
  if (!decision) return respond({ ok: false, msg: "请选择通过或拒绝" }, 400);
  const db = await getDb();
  if (decision === "approve") {
    const { data, error } = await db.rpc("catball_insider_approve", {
      p_id: id,
      p_actor: adminEmail,
      p_note: note,
    });
    if (error) {
      if (isMissingInsiderTable(error)) {
        return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行最新的 Insider 数据库迁移" }, 500);
      }
      throw error;
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || row.ok !== true) {
      return respond({ ok: false, msg: row?.msg || "申请不存在或已经处理过了" }, 409);
    }
    return respond({ ok: true, msg: row.msg || "已通过 Insider 申请，并按会员等级扣费", email: row.email || "" });
  }
  const { data, error } = await db.from("catball_insider_applications")
    .update({
      status: "rejected",
      review_note: note,
      reviewed_at: new Date().toISOString(),
      reviewed_by: adminEmail,
    })
    .eq("id", id)
    .eq("status", "pending")
    .select("id,email")
    .maybeSingle();
  if (error) {
    if (isMissingInsiderTable(error)) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行最新的 Insider 数据库迁移" }, 500);
    }
    throw error;
  }
  if (!data) return respond({ ok: false, msg: "这条申请不存在或已经处理过了" }, 409);
  return respond({ ok: true, msg: "已拒绝该申请", email: data.email });
}

async function handleInsiderRevoke(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以取消 Insider" }, 403);
  }
  const raw = Array.isArray(body.emails) ? body.emails : [];
  const emails = raw
    .map((item) => normalizeEmail(item))
    .filter((item) => validEmail(item) && !adminEmails().includes(item))
    .slice(0, 100);
  if (!emails.length) return respond({ ok: false, msg: "请选择要取消 Insider 的账号" }, 400);
  const db = await getDb();
  const { data, error } = await db.from("catball_profiles")
    .update({ is_insider: false, insider_at: null, updated_at: new Date().toISOString() })
    .in("email", emails)
    .select("email");
  if (error) {
    if (isMissingInsiderTable(error)) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行最新的 Insider 数据库迁移" }, 500);
    }
    throw error;
  }
  return respond({ ok: true, msg: `已取消 ${data?.length || 0} 个账号的 Insider 身份`, updated: data?.length || 0 });
}

async function handleInsiderSetting(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以修改预览开关" }, 403);
  }
  const enabled = body.enabled === true;
  const db = await getDb();
  const { error } = await db.from("catball_site_settings").upsert({
    key: "insider_preview",
    value: { enabled },
    updated_at: new Date().toISOString(),
    updated_by: adminEmail,
  }, { onConflict: "key" });
  if (error) {
    if (isMissingInsiderTable(error)) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行最新的 Insider 数据库迁移" }, 500);
    }
    throw error;
  }
  return respond({ ok: true, msg: enabled ? "已开启 Insider 预览空间" : "已关闭 Insider 预览空间", enabled });
}

async function handleSharedStatus() {
  const db = await getDb();
  const { data, error } = await db.from("catball_site_settings")
    .select("value,updated_at")
    .eq("key", "shared_account")
    .maybeSingle();
  if (error) {
    if ((error as { code?: string }).code === "42P01") {
      return respond({
        ok: true,
        setupRequired: true,
        enabled: false,
        username: "PUBLIC",
        email: "public@catball.local",
        msg: "请先执行 20261220_shared_account.sql",
      });
    }
    throw error;
  }
  const value = data?.value && typeof data.value === "object"
    ? data.value as Record<string, unknown>
    : {};
  return respond({
    ok: true,
    setupRequired: !data,
    enabled: value.enabled === true,
    username: String(value.username || "PUBLIC"),
    email: String(value.email || "public@catball.local"),
    updatedAt: data?.updated_at || null,
    msg: value.enabled === true ? "共用账户已开启" : "共用账户已关闭",
  });
}

async function handleSharedSetting(adminEmail: string, body: Record<string, unknown>) {
  if (!adminEmails().includes(adminEmail)) {
    return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以修改共用账户开关" }, 403);
  }
  const enabled = body.enabled === true;
  const db = await getDb();
  const username = String(body.username || "PUBLIC").trim().toUpperCase() || "PUBLIC";
  const sharedEmail = String(body.email || "public@catball.local").trim().toLowerCase();
  if (!/^PUBLIC$/.test(username) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sharedEmail)) {
    return respond({ ok: false, msg: "共用账户名称或邮箱格式不正确" }, 400);
  }
  const { error } = await db.from("catball_site_settings").upsert({
    key: "shared_account",
    value: { enabled, username, email: sharedEmail },
    updated_at: new Date().toISOString(),
    updated_by: adminEmail,
  }, { onConflict: "key" });
  if (error) {
    if ((error as { code?: string }).code === "42P01") {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "请先执行 20261220_shared_account.sql" }, 500);
    }
    throw error;
  }
  return respond({
    ok: true,
    enabled,
    username,
    email: sharedEmail,
    msg: enabled ? "已开启共用账户 PUBLIC" : "已关闭共用账户 PUBLIC",
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return respond({ ok: false, msg: "仅支持 POST 请求" }, 405);
  }
  try {
    const body = await req.json() as Record<string, unknown>;
    if (body.type === "store-catalog") return await handleStoreCatalog();
    let email: string;
    try {
      email = await authenticate(body.token);
    } catch {
      return respond({ ok: false, code: "UNAUTHORIZED", msg: "登录已过期，请重新登录站长账户" }, 401);
    }
    if (!adminEmails().includes(email)) {
      return respond({ ok: false, code: "FORBIDDEN", msg: "只有站长账户可以使用此功能" }, 403);
    }

    if (body.type === "admin-users") return await handleUsers(email);
    if (body.type === "admin-store-config") return await handleStoreConfig(email);
    if (body.type === "admin-store-save") return await handleStoreSave(email, body);
    if (body.type === "admin-insider-overview") return await handleInsiderOverview(email);
    if (body.type === "admin-insider-review") return await handleInsiderReview(email, body);
    if (body.type === "admin-insider-revoke") return await handleInsiderRevoke(email, body);
    if (body.type === "admin-insider-setting") return await handleInsiderSetting(email, body);
    if (body.type === "admin-shared-status") return await handleSharedStatus();
    if (body.type === "admin-shared-setting") return await handleSharedSetting(email, body);
    if (body.type === "admin-account-action") return await handleAccountAction(email, body);
    if (body.type === "admin-send-mail") return await handleSend(email, body);
    return respond({ ok: false, msg: "不支持的请求类型" }, 400);
  } catch (error) {
    console.error("admin-console error", error);
    return respond({
      ok: false,
      msg: error instanceof Error ? error.message : "服务器暂时不可用",
    }, 500);
  }
});
