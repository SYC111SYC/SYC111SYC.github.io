import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const DEFAULT_ADMIN = "syc0705@outlook.com";
const SHARED_EMAIL = "public@catball.local";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Db = ReturnType<typeof createClient>;

type Profile = {
  email: string;
  pet_name: string | null;
  nickname?: string | null;
  points: number | null;
  food?: number | null;
  revision: number | null;
  inventory?: Record<string, unknown> | null;
  is_shared?: boolean | null;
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

async function loadProfile(db: Db, email: string): Promise<Profile | null> {
  const full = await db.from("catball_profiles")
    .select("email,pet_name,nickname,points,food,revision,inventory,is_shared")
    .eq("email", email)
    .maybeSingle();
  if (!full.error) return full.data as Profile | null;
  if (!isMissingSchema(full.error)) throw full.error;

  // 兼容尚未执行 nickname / is_shared 迁移的旧库。
  const basic = await db.from("catball_profiles")
    .select("email,pet_name,points,food,revision,inventory")
    .eq("email", email)
    .maybeSingle();
  if (basic.error) throw basic.error;
  return basic.data ? { ...(basic.data as Profile), is_shared: email === SHARED_EMAIL } : null;
}

async function loadMembership(db: Db, email: string) {
  const { data, error } = await db.from("catball_memberships")
    .select("tier,expires_at")
    .eq("email", email)
    .maybeSingle();
  if (error) {
    if (isMissingSchema(error)) return null;
    throw error;
  }
  return data as { tier?: string; expires_at?: string } | null;
}

function displayName(profile: Profile | null): string {
  const value = String(profile?.nickname || profile?.pet_name || "猫球").trim();
  return (value || "猫球").slice(0, 16);
}

function profileState(profile: Profile | null): Record<string, unknown> | null {
  if (!profile) return null;
  return {
    petName: profile.pet_name || "猫球",
    food: Number(profile.food) || 0,
    points: Number(profile.points) || 0,
    inventory: profile.inventory || {},
  };
}

function normalizeAnswer(value: unknown): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function getIdentity(db: Db, email: string) {
  const profile = await loadProfile(db, email);
  const membership = await loadMembership(db, email);
  const isAdmin = adminEmails().includes(email);
  const shared = Boolean(profile?.is_shared) || email === SHARED_EMAIL;
  const tier = String(membership?.tier || "");
  const expiresAt = String(membership?.expires_at || "");
  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : 0;
  const memberActive = Boolean(
    (tier === "pro" || tier === "ultimate") && Number.isFinite(expiresMs) && expiresMs > Date.now(),
  );
  return {
    email,
    profile,
    isAdmin,
    shared,
    tier,
    expiresAt,
    memberActive,
    canPost: !shared && (isAdmin || memberActive),
    canSolve: !shared,
    points: Number(profile?.points) || 0,
    displayName: displayName(profile),
  };
}

async function listProblems(db: Db, email: string, isAdmin: boolean): Promise<Response> {
  const { data, error } = await db.from("catball_problems")
    .select("id,title,description,bounty,creator_email,creator_name,status,winner_email,winner_name,answer,created_at,solved_at,closed_at")
    .order("created_at", { ascending: false })
    .limit(80);

  if (error) {
    console.error("problems list failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: true,
        problems: [],
        setupRequired: true,
        msg: "题目悬赏数据表尚未初始化，请先执行 20261221_problems.sql。",
      });
    }
    return respond({ ok: false, msg: "悬赏列表读取失败，请稍后重试" }, 500);
  }

  const rows = (data || []) as Record<string, unknown>[];
  let submissions: Record<string, unknown>[] = [];
  if (email && rows.length) {
    const ids = rows.map((row) => String(row.id || "")).filter(Boolean);
    if (ids.length) {
      const result = await db.from("catball_problem_submissions")
        .select("problem_id,answer,is_correct,created_at")
        .eq("solver_email", email)
        .in("problem_id", ids);
      if (result.error) {
        console.error("problems submissions failed", result.error);
        if (isMissingSchema(result.error)) {
          return respond({
            ok: true,
            problems: [],
            setupRequired: true,
            msg: "题目悬赏数据表尚未初始化，请先执行 20261221_problems.sql。",
          });
        }
      } else {
        submissions = (result.data || []) as Record<string, unknown>[];
      }
    }
  }

  const submissionMap = new Map<string, Record<string, unknown>>();
  for (const submission of submissions) {
    submissionMap.set(String(submission.problem_id), submission);
  }
  const admins = adminEmails();

  const problems = rows.map((row) => {
    const creatorEmail = normalizeEmail(row.creator_email);
    const winnerEmail = normalizeEmail(row.winner_email);
    const status = String(row.status || "open");
    const isCreator = Boolean(email && creatorEmail === email);
    const isWinner = Boolean(email && winnerEmail === email);
    const answerPublic = status === "solved";
    const canSeeAnswer = answerPublic || isCreator || isAdmin;
    const mine = submissionMap.get(String(row.id));
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      bounty: Number(row.bounty) || 0,
      status,
      creatorName: row.creator_name || "猫球",
      creatorRole: admins.includes(creatorEmail) ? "admin" : "member",
      winnerName: row.winner_name || "",
      createdAt: row.created_at,
      solvedAt: row.solved_at || null,
      closedAt: row.closed_at || null,
      isCreator,
      isWinner,
      canClose: status === "open" && (isCreator || isAdmin),
      answerVisible: canSeeAnswer,
      answer: canSeeAnswer ? row.answer : null,
      mySubmission: mine ? {
        answer: mine.answer,
        correct: Boolean(mine.is_correct),
        createdAt: mine.created_at,
      } : null,
    };
  });

  return respond({
    ok: true,
    problems,
    authenticated: Boolean(email),
    isAdmin,
  });
}


// ---------------------------------------------------------------------------
// 提问与讨论
// ---------------------------------------------------------------------------
async function listQuestions(db: Db, email: string, isAdmin: boolean): Promise<Response> {
  const { data, error } = await db.from("catball_questions")
    .select("id,title,description,bounty,asker_email,asker_name,status,accepted_name,created_at,accepted_at,closed_at")
    .order("created_at", { ascending: false })
    .limit(80);

  if (error) {
    console.error("questions list failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: true,
        questions: [],
        setupRequired: true,
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      });
    }
    return respond({ ok: false, msg: "提问列表读取失败，请稍后重试" }, 500);
  }

  const rows = (data || []) as Record<string, unknown>[];
  let answers: Record<string, unknown>[] = [];
  let comments: Record<string, unknown>[] = [];

  if (rows.length) {
    const ids = rows.map((row) => String(row.id || "")).filter(Boolean);
    if (ids.length) {
      const [answersResult, commentsResult] = await Promise.all([
        db.from("catball_question_answers")
          .select("question_id,author_email")
          .in("question_id", ids)
          .limit(2000),
        db.from("catball_question_comments")
          .select("question_id")
          .in("question_id", ids)
          .limit(2000),
      ]);
      if (answersResult.error || commentsResult.error) {
        const err = answersResult.error || commentsResult.error;
        console.error("questions counts failed", err);
        if (isMissingSchema(err)) {
          return respond({
            ok: true,
            questions: [],
            setupRequired: true,
            msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
          });
        }
        return respond({ ok: false, msg: "提问列表读取失败，请稍后重试" }, 500);
      }
      answers = (answersResult.data || []) as Record<string, unknown>[];
      comments = (commentsResult.data || []) as Record<string, unknown>[];
    }
  }

  const answerCounts = new Map<string, number>();
  const commentCounts = new Map<string, number>();
  const myAnswers = new Set<string>();
  for (const answer of answers) {
    const id = String(answer.question_id || "");
    answerCounts.set(id, (answerCounts.get(id) || 0) + 1);
    if (email && normalizeEmail(answer.author_email) === email) myAnswers.add(id);
  }
  for (const comment of comments) {
    const id = String(comment.question_id || "");
    commentCounts.set(id, (commentCounts.get(id) || 0) + 1);
  }

  const questions = rows.map((row) => {
    const askerEmail = normalizeEmail(row.asker_email);
    const isAsker = Boolean(email && askerEmail === email);
    const status = String(row.status || "open");
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      bounty: Number(row.bounty) || 0,
      status,
      askerName: row.asker_name || "猫球",
      askerRole: isAdmin && adminEmails().includes(askerEmail) ? "admin" : "user",
      acceptedName: row.accepted_name || "",
      createdAt: row.created_at,
      acceptedAt: row.accepted_at || null,
      closedAt: row.closed_at || null,
      answerCount: answerCounts.get(String(row.id)) || 0,
      commentCount: commentCounts.get(String(row.id)) || 0,
      isAsker,
      myAnswer: myAnswers.has(String(row.id)),
      canAccept: Boolean(isAsker && status === "open"),
      canClose: Boolean((isAsker || isAdmin) && status === "open"),
    };
  });

  return respond({
    ok: true,
    questions,
    authenticated: Boolean(email),
    isAdmin,
  });
}

async function questionDetail(
  db: Db,
  email: string,
  isAdmin: boolean,
  body: Record<string, unknown>,
): Promise<Response> {
  const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
  if (!UUID_RE.test(questionId)) {
    return respond({ ok: false, code: "INVALID_QUESTION", msg: "问题编号无效" }, 400);
  }

  const { data, error } = await db.from("catball_questions")
    .select("id,title,description,bounty,asker_email,asker_name,status,accepted_answer_id,accepted_name,created_at,accepted_at,closed_at")
    .eq("id", questionId)
    .maybeSingle();

  if (error) {
    console.error("question detail failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      });
    }
    return respond({ ok: false, msg: "问题读取失败，请稍后重试" }, 500);
  }
  if (!data) {
    return respond({ ok: false, code: "NOT_FOUND", msg: "这个问题不存在或已被删除" }, 404);
  }

  const question = data as Record<string, unknown>;
  const [answersResult, commentsResult] = await Promise.all([
    db.from("catball_question_answers")
      .select("id,author_email,author_name,body,is_accepted,created_at")
      .eq("question_id", questionId)
      .order("created_at", { ascending: true })
      .limit(200),
    db.from("catball_question_comments")
      .select("id,answer_id,author_email,author_name,body,created_at")
      .eq("question_id", questionId)
      .order("created_at", { ascending: true })
      .limit(300),
  ]);

  const queryError = answersResult.error || commentsResult.error;
  if (queryError) {
    console.error("question detail children failed", queryError);
    if (isMissingSchema(queryError)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      });
    }
    return respond({ ok: false, msg: "回答或讨论读取失败，请稍后重试" }, 500);
  }

  const answers = (answersResult.data || []) as Record<string, unknown>[];
  const comments = (commentsResult.data || []) as Record<string, unknown>[];
  const identity = email ? await getIdentity(db, email) : null;
  const askerEmail = normalizeEmail(question.asker_email);
  const isAsker = Boolean(email && askerEmail === email);
  const status = String(question.status || "open");
  const commentsByAnswer = new Map<string, Record<string, unknown>[]>();
  const discussion: Record<string, unknown>[] = [];

  for (const comment of comments) {
    const answerId = String(comment.answer_id || "");
    const item = {
      id: comment.id,
      authorName: comment.author_name || "猫球",
      body: comment.body,
      createdAt: comment.created_at,
      isMine: Boolean(email && normalizeEmail(comment.author_email) === email),
    };
    if (answerId) {
      const list = commentsByAnswer.get(answerId) || [];
      list.push(item);
      commentsByAnswer.set(answerId, list);
    } else {
      discussion.push(item);
    }
  }

  const mappedAnswers = answers.map((answer) => {
    const answerId = String(answer.id || "");
    return {
      id: answerId,
      authorName: answer.author_name || "猫球",
      body: answer.body,
      isAccepted: Boolean(answer.is_accepted),
      isMine: Boolean(email && normalizeEmail(answer.author_email) === email),
      createdAt: answer.created_at,
      comments: commentsByAnswer.get(answerId) || [],
    };
  });
  const myAnswer = mappedAnswers.find((answer) => answer.isMine) || null;

  return respond({
    ok: true,
    question: {
      id: question.id,
      title: question.title,
      description: question.description,
      bounty: Number(question.bounty) || 0,
      status,
      askerName: question.asker_name || "猫球",
      acceptedName: question.accepted_name || "",
      acceptedAnswerId: question.accepted_answer_id || "",
      createdAt: question.created_at,
      acceptedAt: question.accepted_at || null,
      closedAt: question.closed_at || null,
      isAsker,
      canAccept: Boolean(isAsker && status === "open"),
      canClose: Boolean((isAsker || isAdmin) && status === "open"),
      canAnswer: Boolean(identity?.profile && !identity.shared && status === "open" && !isAsker && !myAnswer),
      canDiscuss: Boolean(identity?.profile && !identity.shared && status !== "closed"),
      authenticated: Boolean(email),
      shared: Boolean(identity?.shared),
    },
    answers: mappedAnswers,
    discussion,
    myAnswerId: myAnswer?.id || null,
  });
}

async function askQuestion(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能发布提问", 403);
  if (!identity.profile) {
    return respond({ ok: false, code: "PROFILE_REQUIRED", msg: "云端存档尚未建立，请先刷新主页并等待同步完成" }, 409);
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const bounty = Number(body.bounty);

  if (!title || title.length > 80) {
    return respond({ ok: false, code: "INVALID_TITLE", msg: "问题标题需要 1~80 个字符" }, 400);
  }
  if (!description || description.length > 3000) {
    return respond({ ok: false, code: "INVALID_DESCRIPTION", msg: "问题描述需要 1~3000 个字符" }, 400);
  }
  if (!Number.isSafeInteger(bounty) || bounty < 1 || bounty > 100000) {
    return respond({ ok: false, code: "INVALID_BOUNTY", msg: "提问奖励需为 1~100000 的整数" }, 400);
  }

  const { data, error } = await db.rpc("catball_question_create", {
    p_email: email,
    p_title: title,
    p_description: description,
    p_bounty: bounty,
    p_display_name: identity.displayName,
  }).single();

  if (error) {
    console.error("question create failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "发布提问失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond({
      ok: false,
      code: String(row?.code || "CREATE_FAILED"),
      msg: String(row?.msg || "发布提问失败"),
    });
  }
  return respond({
    ok: true,
    msg: String(row.msg || "提问已发布"),
    questionId: row.question_id,
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

async function answerQuestion(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能回答提问", 403);
  if (!identity.profile) {
    return respond({ ok: false, code: "PROFILE_REQUIRED", msg: "云端存档尚未建立，请刷新主页后再试" }, 409);
  }

  const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
  const answerText = typeof body.answer === "string" ? body.answer.trim() : "";
  if (!UUID_RE.test(questionId)) {
    return respond({ ok: false, code: "INVALID_QUESTION", msg: "问题编号无效" }, 400);
  }
  if (!answerText || answerText.length > 2000) {
    return respond({ ok: false, code: "INVALID_ANSWER", msg: "回答需要 1~2000 个字符" }, 400);
  }

  const { data, error } = await db.rpc("catball_question_answer", {
    p_email: email,
    p_question_id: questionId,
    p_body: answerText,
    p_display_name: identity.displayName,
  }).single();

  if (error) {
    console.error("question answer failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "回答发布失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) return respond({ ok: false, msg: "回答发布失败，请稍后重试" }, 500);
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    answerId: row.answer_id || null,
  });
}

async function commentQuestion(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能参与讨论", 403);
  if (!identity.profile) {
    return respond({ ok: false, code: "PROFILE_REQUIRED", msg: "云端存档尚未建立，请刷新主页后再试" }, 409);
  }

  const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
  const answerId = typeof body.answerId === "string" ? body.answerId.trim() : "";
  const commentText = typeof body.body === "string" ? body.body.trim() : "";
  if (!UUID_RE.test(questionId)) {
    return respond({ ok: false, code: "INVALID_QUESTION", msg: "问题编号无效" }, 400);
  }
  if (answerId && !UUID_RE.test(answerId)) {
    return respond({ ok: false, code: "INVALID_ANSWER", msg: "回答编号无效" }, 400);
  }
  if (!commentText || commentText.length > 1000) {
    return respond({ ok: false, code: "INVALID_COMMENT", msg: "讨论内容需要 1~1000 个字符" }, 400);
  }

  if (answerId) {
    const { data: answer, error: answerError } = await db
      .from("catball_question_answers")
      .select("id")
      .eq("id", answerId)
      .eq("question_id", questionId)
      .maybeSingle();
    if (answerError) throw answerError;
    if (!answer) return respond({ ok: false, code: "ANSWER_NOT_FOUND", msg: "要评论的回答不存在" }, 404);
  }

  const { data, error } = await db.rpc("catball_question_comment", {
    p_email: email,
    p_question_id: questionId,
    p_answer_id: answerId || null,
    p_body: commentText,
    p_display_name: identity.displayName,
  }).single();

  if (error) {
    console.error("question comment failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "讨论发布失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) return respond({ ok: false, msg: "讨论发布失败，请稍后重试" }, 500);
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    commentId: row.comment_id || null,
  });
}

async function acceptAnswer(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能操作提问", 403);

  const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
  const answerId = typeof body.answerId === "string" ? body.answerId.trim() : "";
  if (!UUID_RE.test(questionId) || !UUID_RE.test(answerId)) {
    return respond({ ok: false, code: "INVALID_ANSWER", msg: "问题或回答编号无效" }, 400);
  }

  const { data, error } = await db.rpc("catball_question_accept", {
    p_email: email,
    p_question_id: questionId,
    p_answer_id: answerId,
  }).single();

  if (error) {
    console.error("question accept failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "采纳失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) return respond({ ok: false, msg: "采纳失败，请稍后重试" }, 500);
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    bounty: Number(row.bounty) || 0,
    winnerName: row.winner_name || "",
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

async function closeQuestion(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能操作提问", 403);

  const questionId = typeof body.questionId === "string" ? body.questionId.trim() : "";
  if (!UUID_RE.test(questionId)) {
    return respond({ ok: false, code: "INVALID_QUESTION", msg: "问题编号无效" }, 400);
  }

  const { data, error } = await db.rpc("catball_question_close", {
    p_email: email,
    p_question_id: questionId,
    p_is_admin: identity.isAdmin,
  }).single();

  if (error) {
    console.error("question close failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "提问数据表尚未初始化，请先执行 20261226_problems_questions.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "关闭问题失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) return respond({ ok: false, msg: "关闭问题失败，请稍后重试" }, 500);
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    refunded: Number(row.refunded) || 0,
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

async function me(db: Db, token: unknown): Promise<Response> {
  if (!token) {
    return respond({
      ok: true,
      authenticated: false,
      isAdmin: false,
      shared: false,
      canPost: false,
      canSolve: false,
      points: 0,
      displayName: "",
      membershipTier: "",
      membershipExpiresAt: "",
      state: null,
      revision: 0,
    });
  }
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  return respond({
    ok: true,
    authenticated: true,
    emailMasked: maskEmail(email),
    isAdmin: identity.isAdmin,
    shared: identity.shared,
    canPost: identity.canPost,
    canSolve: identity.canSolve,
    points: identity.points,
    displayName: identity.displayName,
    membershipTier: identity.memberActive ? identity.tier : "",
    membershipExpiresAt: identity.memberActive ? identity.expiresAt : "",
    state: profileState(identity.profile),
    revision: Number(identity.profile?.revision) || 0,
    setupRequired: !identity.profile,
  });
}

function maskEmail(email: string): string {
  const [name, domain] = email.split("@");
  if (!domain) return "***";
  const visible = name.slice(0, Math.min(2, name.length));
  return `${visible}${"*".repeat(Math.max(1, name.length - visible.length))}@${domain}`;
}

async function create(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能发布悬赏", 403);
  if (!identity.profile) {
    return respond({ ok: false, code: "PROFILE_REQUIRED", msg: "云端存档尚未建立，请先刷新主页并等待同步完成" }, 409);
  }

  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const answer = typeof body.answer === "string" ? body.answer.trim() : "";
  const answerNormalized = normalizeAnswer(answer);
  const bounty = Number(body.bounty);

  if (!title || title.length > 80) {
    return respond({ ok: false, code: "INVALID_TITLE", msg: "标题需要 1~80 个字符" }, 400);
  }
  if (!description || description.length > 2000) {
    return respond({ ok: false, code: "INVALID_DESCRIPTION", msg: "题目描述需要 1~2000 个字符" }, 400);
  }
  if (!answer || answer.length > 500) {
    return respond({ ok: false, code: "INVALID_ANSWER", msg: "答案需要 1~500 个字符" }, 400);
  }
  if (!Number.isSafeInteger(bounty) || bounty < 1 || bounty > 100000) {
    return respond({ ok: false, code: "INVALID_BOUNTY", msg: "悬赏积分需为 1~100000 的整数" }, 400);
  }

  const { data, error } = await db.rpc("catball_problem_create", {
    p_email: email,
    p_title: title,
    p_description: description,
    p_answer: answer,
    p_answer_normalized: answerNormalized,
    p_bounty: bounty,
    p_is_admin: identity.isAdmin,
    p_display_name: identity.displayName,
  }).single();

  if (error) {
    console.error("problem create failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "题目悬赏数据库尚未初始化，请先执行 20261221_problems.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "发布悬赏失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row || row.ok !== true) {
    return respond({
      ok: false,
      code: String(row?.code || "CREATE_FAILED"),
      msg: String(row?.msg || "发布悬赏失败"),
    });
  }
  return respond({
    ok: true,
    msg: String(row.msg || "悬赏已发布"),
    problemId: row.problem_id,
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

async function submit(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能参与题目悬赏", 403);
  if (!identity.profile) {
    return respond({ ok: false, code: "PROFILE_REQUIRED", msg: "云端存档尚未建立，请刷新主页后再试" }, 409);
  }

  const problemId = typeof body.problemId === "string" ? body.problemId.trim() : "";
  const answer = typeof body.answer === "string" ? body.answer.trim() : "";
  if (!UUID_RE.test(problemId)) {
    return respond({ ok: false, code: "INVALID_PROBLEM", msg: "题目编号无效" }, 400);
  }
  if (!answer || answer.length > 1000) {
    return respond({ ok: false, code: "INVALID_ANSWER", msg: "提交的答案需要 1~1000 个字符" }, 400);
  }

  const { data, error } = await db.rpc("catball_problem_submit", {
    p_email: email,
    p_problem_id: problemId,
    p_answer: answer,
    p_answer_normalized: normalizeAnswer(answer),
    p_display_name: identity.displayName,
  }).single();

  if (error) {
    console.error("problem submit failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "题目悬赏数据库尚未初始化，请先执行 20261221_problems.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "提交答案失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) {
    return respond({ ok: false, msg: "提交答案失败，请稍后重试" }, 500);
  }
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    correct: row.correct === true,
    bounty: Number(row.bounty) || 0,
    answer: row.answer || null,
    winnerName: row.winner_name || "",
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

async function close(db: Db, token: unknown, body: Record<string, unknown>): Promise<Response> {
  const email = await authenticate(token);
  await ensureNotBanned(db, email);
  const identity = await getIdentity(db, email);
  if (identity.shared) throw new AccessError("SHARED_ACCOUNT", "共用账户不能操作悬赏", 403);

  const problemId = typeof body.problemId === "string" ? body.problemId.trim() : "";
  if (!UUID_RE.test(problemId)) {
    return respond({ ok: false, code: "INVALID_PROBLEM", msg: "题目编号无效" }, 400);
  }

  const { data, error } = await db.rpc("catball_problem_close", {
    p_email: email,
    p_problem_id: problemId,
    p_is_admin: identity.isAdmin,
  }).single();

  if (error) {
    console.error("problem close failed", error);
    if (isMissingSchema(error)) {
      return respond({
        ok: false,
        code: "SETUP_REQUIRED",
        msg: "题目悬赏数据库尚未初始化，请先执行 20261221_problems.sql。",
      }, 500);
    }
    return respond({ ok: false, msg: "关闭悬赏失败，请稍后重试" }, 500);
  }
  const row = data as Record<string, unknown> | null;
  if (!row) {
    return respond({ ok: false, msg: "关闭悬赏失败，请稍后重试" }, 500);
  }
  return respond({
    ok: row.ok === true,
    code: String(row.code || ""),
    msg: String(row.msg || ""),
    refunded: Number(row.refunded) || 0,
    state: row.state,
    revision: Number(row.revision) || 0,
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (req.method !== "POST") {
    return respond({ ok: false, msg: "只支持 POST 请求" }, 405);
  }

  try {
    const body = await req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return respond({ ok: false, msg: "请求格式不正确" }, 400);
    }
    const action = String(body.action || "list");
    const db = await getDb();
    let email = "";
    let isAdmin = false;
    const anonymousActions = new Set(["list", "me", "questions", "questionDetail"]);

    if (body.token) {
      try {
        email = await authenticate(body.token);
        await ensureNotBanned(db, email);
        isAdmin = adminEmails().includes(email);
      } catch (error) {
        if (error instanceof AccessError) throw error;
        if (!anonymousActions.has(action)) throw error;
        email = "";
        isAdmin = false;
      }
    }

    if (action === "list") return await listProblems(db, email, isAdmin);
    if (action === "me") return await me(db, body.token);
    if (action === "create") return await create(db, body.token, body);
    if (action === "submit") return await submit(db, body.token, body);
    if (action === "close") return await close(db, body.token, body);
    if (action === "questions") return await listQuestions(db, email, isAdmin);
    if (action === "questionDetail") return await questionDetail(db, email, isAdmin, body);
    if (action === "ask") return await askQuestion(db, body.token, body);
    if (action === "answer") return await answerQuestion(db, body.token, body);
    if (action === "comment") return await commentQuestion(db, body.token, body);
    if (action === "acceptAnswer") return await acceptAnswer(db, body.token, body);
    if (action === "closeQuestion") return await closeQuestion(db, body.token, body);

    return respond({ ok: false, msg: "未知操作" }, 400);
  } catch (error) {
    if (error instanceof AuthError) {
      return respond({ ok: false, code: "UNAUTHORIZED", msg: "登录已过期，请重新登录" }, 401);
    }
    if (error instanceof AccessError) {
      return respond({ ok: false, code: error.code, msg: error.message }, error.status);
    }
    console.error("problems function failed", error);
    const message = String((error as { message?: string })?.message || "");
    if (message.includes("CATBALL_JWT_SECRET")) {
      return respond({ ok: false, code: "SETUP_REQUIRED", msg: "服务端 JWT 密钥未配置" }, 500);
    }
    return respond({ ok: false, msg: "服务器开小差了，请稍后重试" }, 500);
  }
});
