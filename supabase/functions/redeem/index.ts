import { serve } from "https://deno.land/std@0.190.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Content-Type": "application/json",
};

type RedeemRow = {
  ok: boolean;
  msg: string;
  points: number | null;
  awarded: number | null;
  state: Record<string, unknown> | null;
  revision: number | null;
  remaining: number | null;
  guest: boolean | null;
  membership_tier?: string | null;
  membership_days?: number | null;
  membership_months?: number | null;
  membership_expires_at?: string | null;
};

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return new Response(
      JSON.stringify({ success: false, message: "仅支持 POST 请求" }),
      { status: 405, headers: corsHeaders }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const code = typeof body.code === "string" ? body.code.trim().toUpperCase() : "";
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const requestId = typeof body.requestId === "string" ? body.requestId.trim() : "";
    const bodyGuestId = typeof body.guestId === "string" ? body.guestId.trim() : "";

    if (!code) {
      return new Response(
        JSON.stringify({ success: false, message: "请输入礼品码" }),
        { status: 400, headers: corsHeaders }
      );
    }

    const isGuest = !email || email.toLowerCase() === "guest@local";
    let guestId = bodyGuestId;

    if (isGuest && !/^[A-Za-z0-9_-]{8,64}$/.test(guestId)) {
      const ip = (req.headers.get("x-forwarded-for") || "")
        .split(",")[0]
        .trim();
      const fallback = ip.replace(/[^A-Za-z0-9_-]/g, "_");
      guestId = `ip_${fallback || "unknown"}`;
    }

    if (!isGuest && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return new Response(
        JSON.stringify({ success: false, message: "账号邮箱格式不正确，请重新登录后再试" }),
        { status: 400, headers: corsHeaders }
      );
    }

    if (!isGuest && ["public@catball.local", "public"].includes(email.toLowerCase())) {
      return new Response(
        JSON.stringify({
          success: false,
          code: "SHARED_ACCOUNT",
          message: "共用账户不兑换礼品码；签到和吉运奖励会直接到账积分",
        }),
        { status: 403, headers: corsHeaders }
      );
    }

    const normalizedRequestId = requestId || crypto.randomUUID();
    const redeemEmail = isGuest ? "guest@local" : email;

    // 会员礼品卡按“天”发放。先只读 membership_tier，避免旧库缺
    // membership_days 时把会员码误当成普通积分码烧掉。
    let giftTier = "";
    try {
      const { data: gift } = await supabase
        .from("gift_codes")
        .select("membership_tier")
        .eq("code", code)
        .maybeSingle();
      if (gift?.membership_tier) giftTier = String(gift.membership_tier);
    } catch (error) {
      console.warn("读取会员礼品卡档位失败，按普通积分码处理", error);
    }

    let giftMembership: { tier: string; days: number } | null = null;

    if (giftTier) {
      const { data: gift, error: giftError } = await supabase
        .from("gift_codes")
        .select("membership_days,membership_months")
        .eq("code", code)
        .maybeSingle();

      if (giftError) {
        console.error("会员礼品码按天字段读取失败", giftError);
        return new Response(
          JSON.stringify({
            success: false,
            message: "会员礼品功能尚未初始化，请先在 Supabase 执行 20261220_membership_gift_days.sql。",
          }),
          { status: 500, headers: corsHeaders }
        );
      }

      const days = Number(gift?.membership_days)
        || (Number(gift?.membership_months) || 0) * 30;

      giftMembership = { tier: giftTier, days };
    }

    const { data, error } = giftMembership
      ? await supabase.rpc("catball_redeem_membership_days_v2", {
        p_code: code,
        p_email: redeemEmail,
        p_request_id: normalizedRequestId,
      })
      : await supabase.rpc("catball_redeem_v2", {
        p_code: code,
        p_email: redeemEmail,
        p_guest_key: isGuest ? guestId : null,
        p_request_id: normalizedRequestId,
      });

    if (error) {
      console.error("调用礼品码兑换函数失败：", error);
      return new Response(
        JSON.stringify({
          success: false,
          message: "兑换服务暂时不可用，请稍后重试（" + error.message + "）",
        }),
        { status: 500, headers: corsHeaders }
      );
    }

    const row = (Array.isArray(data) ? data[0] : data) as RedeemRow | null;

    if (!row) {
      return new Response(
        JSON.stringify({ success: false, message: "兑换失败，请稍后重试" }),
        { status: 500, headers: corsHeaders }
      );
    }

    if (!row.ok) {
      return new Response(
        JSON.stringify({
          success: false,
          message: row.msg || "兑换失败",
          remaining: Number(row.remaining) || 0,
        }),
        { status: 400, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        points: row.membership_tier ? 0 : Number(row.points) || 0,
        awarded: row.membership_tier ? 0 : Number(row.awarded) || 0,
        remaining: Math.max(0, Number(row.remaining) || 0),
        guest: Boolean(row.guest),
        revision: Number(row.revision) || 0,
        state: row.state || null,
        membership: row.membership_tier
          ? {
            tier: row.membership_tier,
            days: Number(row.membership_days) || giftMembership?.days || 0,
            expiresAt: row.membership_expires_at || "",
          }
          : null,
        message: row.msg || "兑换成功",
      }),
      { headers: corsHeaders }
    );
  } catch (e) {
    console.error("礼品码兑换全局异常：", e);
    return new Response(
      JSON.stringify({ success: false, message: "服务器异常，请稍后重试" }),
      { status: 500, headers: corsHeaders }
    );
  }
});
