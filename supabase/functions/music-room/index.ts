import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const DEFAULT_ADMIN = "syc0705@outlook.com";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INSTRUMENTS = new Set([
  "piano", "epiano", "synth", "bass", "strings", "bell", "organ", "pluck", "pad",
]);
const MAX_TITLE = 80;
const MAX_DESC = 500;
const MAX_COMMENT = 500;
const MAX_PROJECT_BYTES = 220_000;
const DAILY_COMMENTS = 30;

type Db = ReturnType<typeof createClient>;

type Track = {
  id: string;
  name: string;
  instrument: string;
  color: string;
  mute: boolean;
  solo: boolean;
  gain: number;
  notes: Note[];
};

type Note = {
  id: string;
  pitch: number;
  start: number;
  dur: number;
};

class AuthError extends Error {
  constructor() {
    super("UNAUTHORIZED");
    this.name = "AuthError";
  }
}

class AccessError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "AccessError";
    this.code = code;
    this.status = status;
  }
}

class InputError extends Error {
  code: string;
  constructor(message: string, code = "INVALID_INPUT") {
    super(message);
    this.name = "InputError";
    this.code = code;
  }
}

function respond(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function validEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function adminEmails(): string[] {
  const raw = Deno.env.get("CATBALL_ADMIN_EMAILS") || DEFAULT_ADMIN;
  return raw.split(",").map(normalizeEmail).filter(validEmail);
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
  if (typeof token !== "string") throw new AuthError();
  const parts = token.split(".");
  if (parts.length !== 3) throw new AuthError();
  try {
    const header = JSON.parse(decoder.decode(base64UrlDecode(parts[0])));
    if (header.alg !== "HS256") throw new AuthError();
    const content = `${parts[0]}.${parts[1]}`;
    const valid = await crypto.subtle.verify(
      "HMAC",
      await getSigningKey(),
      base64UrlDecode(parts[2]),
      encoder.encode(content),
    );
    if (!valid) throw new AuthError();
    const payload = JSON.parse(decoder.decode(base64UrlDecode(parts[1])));
    if (!Number.isFinite(payload.exp) || payload.exp * 1000 <= Date.now()) throw new AuthError();
    if (payload.purpose) throw new AuthError();
    const email = normalizeEmail(payload.sub || payload.email);
    if (!validEmail(email)) throw new AuthError();
    return email;
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError();
  }
}

async function getDb(): Promise<Db> {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) throw new Error("Supabase 环境变量缺失");
  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function isMissingSchema(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "42P01" || code === "42703" || code === "42883" || code === "PGRST202";
}

async function ensureNotBanned(db: Db, email: string): Promise<void> {
  const { data, error } = await db.from("catball_bans")
    .select("reason")
    .eq("email", email)
    .maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return;
    throw error;
  }
  if (data) {
    const reason = String((data as { reason?: string }).reason || "").trim();
    throw new AccessError(
      "BANNED",
      reason ? `账号已被封禁：${reason}` : "账号已被封禁，请联系站长",
      403,
    );
  }
}

async function getIdentity(db: Db, email: string) {
  const { data, error } = await db.from("catball_profiles")
    .select("pet_name,nickname")
    .eq("email", email)
    .maybeSingle();
  if (error && !isMissingSchema(error)) throw error;
  const profile = (data || {}) as { pet_name?: string | null; nickname?: string | null };
  const name = String(profile.nickname || profile.pet_name || email.split("@")[0] || "猫球").trim();
  return {
    email,
    name: (name || "猫球").slice(0, 24),
    isAdmin: adminEmails().includes(email),
  };
}

function cleanText(value: unknown, max: number): string {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function safeId(value: unknown, prefix: string): string {
  const text = String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
  return text || `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

function normalizeProject(raw: unknown): {
  project: Record<string, unknown>;
  bpm: number;
  bars: number;
  trackCount: number;
  noteCount: number;
} {
  if (typeof raw === "string") {
    if (raw.length > MAX_PROJECT_BYTES) throw new InputError("谱面数据过大");
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new InputError("谱面格式不正确");
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputError("谱面格式不正确");
  }
  let json = "";
  try {
    json = JSON.stringify(raw);
  } catch {
    throw new InputError("谱面格式不正确");
  }
  if (json.length > MAX_PROJECT_BYTES) throw new InputError("谱面数据过大");

  const source = raw as Record<string, unknown>;
  const bpm = clampInt(source.bpm, 40, 240, 120);
  const bars = clampInt(source.bars, 1, 64, 8);
  const steps = bars * 16;
  const rawTracks = Array.isArray(source.tracks) ? source.tracks : [];
  if (!rawTracks.length) throw new InputError("至少需要一条轨道");
  if (rawTracks.length > 8) throw new InputError("最多支持 8 条轨道");

  let noteCount = 0;
  const tracks: Track[] = rawTracks.map((entry, trackIndex) => {
    const track = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const instrument = String(track.instrument || "piano");
    const color = /^#[0-9a-f]{6}$/i.test(String(track.color || ""))
      ? String(track.color).toLowerCase()
      : "#63e6be";
    const rawNotes = Array.isArray(track.notes) ? track.notes : [];
    if (rawNotes.length > 1200) throw new InputError("单条轨道音符过多");
    const notes: Note[] = [];
    for (const noteEntry of rawNotes) {
      const note = noteEntry && typeof noteEntry === "object" ? noteEntry as Record<string, unknown> : {};
      const pitch = clampInt(note.pitch, 0, 127, -1);
      const start = clampInt(note.start, 0, steps - 1, -1);
      if (pitch < 0 || start < 0) continue;
      const dur = clampInt(note.dur, 1, steps - start, 1);
      notes.push({
        id: safeId(note.id, "n"),
        pitch,
        start,
        dur,
      });
      noteCount += 1;
      if (noteCount > 6000) throw new InputError("整份谱面音符过多");
    }
    return {
      id: safeId(track.id, "t"),
      name: cleanText(track.name, 20) || `轨道 ${trackIndex + 1}`,
      instrument: INSTRUMENTS.has(instrument) ? instrument : "piano",
      color,
      mute: Boolean(track.mute),
      solo: Boolean(track.solo),
      gain: Math.max(0, Math.min(1, Number(track.gain) || 0.8)),
      notes,
    };
  });

  return {
    project: {
      version: 1,
      bpm,
      bars,
      beatsPerBar: 4,
      grid: 16,
      tracks,
      updatedAt: new Date().toISOString(),
    },
    bpm,
    bars,
    trackCount: tracks.length,
    noteCount,
  };
}

function scoreRow(row: Record<string, unknown>, email: string, liked: boolean) {
  return {
    id: row.id,
    title: row.title,
    description: row.description || "",
    author: row.owner_name || "猫球",
    bpm: Number(row.bpm) || 120,
    bars: Number(row.bars) || 8,
    trackCount: Number(row.track_count) || 1,
    noteCount: Number(row.note_count) || 0,
    likeCount: Number(row.like_count) || 0,
    commentCount: Number(row.comment_count) || 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sharedAt: row.shared_at || null,
    shared: Boolean(row.shared),
    liked,
    isMine: Boolean(email && normalizeEmail(row.owner_email) === email),
  };
}

async function listScores(db: Db, email: string, mine: boolean): Promise<Response> {
  const select = "id,owner_email,owner_name,title,description,shared,bpm,bars,track_count,note_count,like_count,comment_count,created_at,updated_at,shared_at";
  let query = db.from("catball_music_scores").select(select);
  if (mine) {
    if (!email) throw new AuthError();
    query = query.eq("owner_email", email);
  } else {
    query = query.eq("shared", true);
  }
  const { data, error } = await query
    .order(mine ? "updated_at" : "shared_at", { ascending: false })
    .limit(60);
  if (error) {
    console.error("music list failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: true,
        scores: [],
        setupRequired: true,
        msg: "谱面社区数据表尚未初始化，请先执行 20261228_music_room.sql。",
      });
    }
    return respond({ ok: false, msg: "谱面列表读取失败，请稍后重试" }, 500);
  }
  const rows = (data || []) as Record<string, unknown>[];
  const liked = new Set<string>();
  if (email && rows.length) {
    const ids = rows.map((row) => String(row.id || "")).filter(Boolean);
    if (ids.length) {
      const result = await db.from("catball_music_likes")
        .select("score_id")
        .eq("email", email)
        .in("score_id", ids);
      if (!result.error) {
        for (const item of (result.data || []) as Record<string, unknown>[]) {
          liked.add(String(item.score_id || ""));
        }
      }
    }
  }
  return respond({
    ok: true,
    scores: rows.map((row) => scoreRow(row, email, liked.has(String(row.id)))),
    authenticated: Boolean(email),
    mine,
  });
}

async function scoreDetail(db: Db, email: string, body: Record<string, unknown>): Promise<Response> {
  const scoreId = typeof body.scoreId === "string" ? body.scoreId.trim() : "";
  if (!UUID_RE.test(scoreId)) return respond({ ok: false, code: "INVALID_SCORE", msg: "谱面编号无效" }, 400);

  const { data, error } = await db.from("catball_music_scores")
    .select("id,owner_email,owner_name,title,description,shared,bpm,bars,track_count,note_count,like_count,comment_count,project,created_at,updated_at,shared_at")
    .eq("id", scoreId)
    .maybeSingle();
  if (error) {
    console.error("music detail failed", error);
    if (isMissingSchema(error)) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "谱面社区数据表尚未初始化" }, 500);
    }
    return respond({ ok: false, msg: "谱面读取失败，请稍后重试" }, 500);
  }
  if (!data) return respond({ ok: false, code: "NOT_FOUND", msg: "谱面不存在或已被删除" }, 404);

  const row = data as Record<string, unknown>;
  const ownerEmail = normalizeEmail(row.owner_email);
  const isMine = Boolean(email && ownerEmail === email);
  if (!row.shared && !isMine) {
    return respond({ ok: false, code: "NOT_FOUND", msg: "谱面不存在或尚未公开" }, 404);
  }

  let liked = false;
  if (email) {
    const result = await db.from("catball_music_likes")
      .select("id")
      .eq("score_id", scoreId)
      .eq("email", email)
      .maybeSingle();
    liked = Boolean(result.data);
  }

  const commentsResult = await db.from("catball_music_comments")
    .select("id,author_name,body,created_at,email")
    .eq("score_id", scoreId)
    .order("created_at", { ascending: true })
    .limit(100);

  return respond({
    ok: true,
    score: {
      ...scoreRow(row, email, liked),
      project: row.project,
    },
    comments: (commentsResult.data || []).map((comment) => {
      const item = comment as Record<string, unknown>;
      return {
        id: item.id,
        author: item.author_name || "猫球",
        body: item.body,
        createdAt: item.created_at,
        isMine: Boolean(email && normalizeEmail(item.email) === email),
      };
    }),
    authenticated: Boolean(email),
  });
}

async function saveScore(db: Db, email: string, identity: { name: string }, body: Record<string, unknown>): Promise<Response> {
  const normalized = normalizeProject(body.project);
  const title = cleanText(body.title, MAX_TITLE) || "未命名谱面";
  const description = cleanText(body.description, MAX_DESC);
  const scoreIdRaw = typeof body.scoreId === "string" ? body.scoreId.trim() : "";
  const scoreId = scoreIdRaw ? (UUID_RE.test(scoreIdRaw) ? scoreIdRaw : null) : null;
  if (scoreIdRaw && !scoreId) throw new InputError("谱面编号无效", "INVALID_SCORE");
  const share = body.share === true ? true : body.share === false ? false : null;

  const { data, error } = await db.rpc("catball_music_save", {
    p_email: email,
    p_name: identity.name,
    p_score_id: scoreId,
    p_title: title,
    p_description: description,
    p_project: normalized.project,
    p_bpm: normalized.bpm,
    p_bars: normalized.bars,
    p_track_count: normalized.trackCount,
    p_note_count: normalized.noteCount,
    p_share: share,
  }).single();

  if (error) {
    console.error("music save failed", error);
    if (isMissingSchema(error)) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "谱面社区数据表尚未初始化" }, 500);
    }
    return respond({ ok: false, msg: "保存谱面失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond({ ok: false, code: "SAVE_FAILED", msg: String(row?.msg || "保存谱面失败") }, 409);
  }
  return respond({
    ok: true,
    scoreId: row.score_id,
    msg: String(row.msg || "已保存"),
    bpm: normalized.bpm,
    bars: normalized.bars,
    trackCount: normalized.trackCount,
    noteCount: normalized.noteCount,
  });
}

async function toggleLike(db: Db, email: string, body: Record<string, unknown>): Promise<Response> {
  const scoreId = typeof body.scoreId === "string" ? body.scoreId.trim() : "";
  if (!UUID_RE.test(scoreId)) throw new InputError("谱面编号无效", "INVALID_SCORE");
  const { data, error } = await db.rpc("catball_music_toggle_like", {
    p_email: email,
    p_score_id: scoreId,
  }).single();
  if (error) {
    console.error("music like failed", error);
    return respond({ ok: false, msg: "点赞失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  return respond({
    ok: Boolean(row?.ok),
    liked: Boolean(row?.liked),
    likeCount: Number(row?.like_count) || 0,
    msg: String(row?.msg || ""),
  });
}

async function addComment(db: Db, email: string, identity: { name: string }, body: Record<string, unknown>): Promise<Response> {
  const scoreId = typeof body.scoreId === "string" ? body.scoreId.trim() : "";
  if (!UUID_RE.test(scoreId)) throw new InputError("谱面编号无效", "INVALID_SCORE");
  const text = cleanText(body.body, MAX_COMMENT);
  if (!text) throw new InputError("评论不能为空");
  if (text.length > MAX_COMMENT) throw new InputError(`评论最多 ${MAX_COMMENT} 字`);

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const countResult = await db.from("catball_music_comments")
    .select("id", { count: "exact", head: true })
    .eq("email", email)
    .gte("created_at", since);
  if (countResult.error && !isMissingSchema(countResult.error)) throw countResult.error;
  if ((countResult.count || 0) >= DAILY_COMMENTS) {
    return respond({ ok: false, code: "RATE_LIMIT", msg: "今天已经评论很多了，明天再来喵~" }, 429);
  }

  const { data, error } = await db.rpc("catball_music_add_comment", {
    p_email: email,
    p_name: identity.name,
    p_score_id: scoreId,
    p_body: text,
  }).single();
  if (error) {
    console.error("music comment failed", error);
    return respond({ ok: false, msg: "评论失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  return respond({
    ok: Boolean(row?.ok),
    commentId: row?.comment_id || null,
    commentCount: Number(row?.comment_count) || 0,
    msg: String(row?.msg || ""),
  });
}

async function deleteScore(db: Db, email: string, body: Record<string, unknown>): Promise<Response> {
  const scoreId = typeof body.scoreId === "string" ? body.scoreId.trim() : "";
  if (!UUID_RE.test(scoreId)) throw new InputError("谱面编号无效", "INVALID_SCORE");
  const { data, error } = await db.rpc("catball_music_delete", {
    p_email: email,
    p_score_id: scoreId,
  }).single();
  if (error) {
    console.error("music delete failed", error);
    return respond({ ok: false, msg: "删除失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  return respond({ ok: Boolean(row?.ok), msg: String(row?.msg || "") });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return respond({ ok: false, msg: "只支持 POST 请求" }, 405);

  try {
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return respond({ ok: false, msg: "请求格式不正确" }, 400);
    }
    const action = String(body.action || "list");
    const db = await getDb();
    let email = "";
    let identity: { name: string; email: string; isAdmin: boolean } | null = null;
    const publicActions = new Set(["list", "detail", "comments"]);

    if (body.token) {
      try {
        email = await authenticate(body.token);
        await ensureNotBanned(db, email);
        identity = await getIdentity(db, email);
      } catch (error) {
        if (error instanceof AccessError) throw error;
        if (!publicActions.has(action)) throw error;
        email = "";
        identity = null;
      }
    }

    if (action === "list") return await listScores(db, email, false);
    if (action === "mine") return await listScores(db, email, true);
    if (action === "detail") return await scoreDetail(db, email, body);
    if (action === "save") {
      if (!identity) throw new AuthError();
      return await saveScore(db, email, identity, body);
    }
    if (action === "like") {
      if (!identity) throw new AuthError();
      return await toggleLike(db, email, body);
    }
    if (action === "comment") {
      if (!identity) throw new AuthError();
      return await addComment(db, email, identity, body);
    }
    if (action === "delete") {
      if (!identity) throw new AuthError();
      return await deleteScore(db, email, body);
    }
    if (action === "comments") return await scoreDetail(db, email, body);

    return respond({ ok: false, msg: "未知操作" }, 400);
  } catch (error) {
    if (error instanceof AuthError) {
      return respond({ ok: false, code: "UNAUTHORIZED", msg: "登录已过期，请重新登录" }, 401);
    }
    if (error instanceof InputError) {
      return respond({ ok: false, code: error.code, msg: error.message }, 400);
    }
    if (error instanceof AccessError) {
      return respond({ ok: false, code: error.code, msg: error.message }, error.status);
    }
    console.error("music room function failed", error);
    const message = String((error as { message?: string })?.message || "");
    if (message.includes("CATBALL_JWT_SECRET")) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "服务端 JWT 密钥未配置" }, 500);
    }
    return respond({ ok: false, msg: "服务器开小差了，请稍后重试" }, 500);
  }
});
