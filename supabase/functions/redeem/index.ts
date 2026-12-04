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
    const { code, email } = await req.json();
    if (!code || typeof code !== "string" || !email || typeof email !== "string") {
      return new Response(
        JSON.stringify({ success: false, message: "请提供礼品码和邮箱" }),
        { status: 400, headers: corsHeaders }
      );
    }
    const codeKey = code.trim().toUpperCase();
    const userEmail = email.trim();
    console.log("收到兑换码：", codeKey, "邮箱：", userEmail);

    // 查询礼品库存
    const { data: record, error } = await supabase
      .from("gift_codes")
      .select("*")
      .eq("code", codeKey)
      .maybeSingle();

    if (error) {
      console.error("查询 gift_codes 失败：", error);
      return new Response(
        JSON.stringify({ success: false, message: "查询礼品码失败：" + error.message }),
        { status: 500, headers: corsHeaders }
      );
    }
    if (!record) {
      return new Response(
        JSON.stringify({ success: false, message: "无效的礼品码" }),
        { status: 400, headers: corsHeaders }
      );
    }
    if (record.redeemed) {
      return new Response(
        JSON.stringify({ success: false, message: "该礼品码已经兑换过" }),
        { status: 400, headers: corsHeaders }
      );
    }

    const now = new Date().toISOString();
    const requestId = crypto.randomUUID();

    // 先写兑换流水：code 为主键，可顺便防止并发重复兑换。
    // 线上表结构是 add_points(text)，仓库迁移里是 points(integer)，两种都兼容；
    // 线上表没有 redeemed_at 列，所以流水里不写它。
    const baseRow = { code: codeKey, email: userEmail, request_id: requestId };
    let insertErr = (await supabase
      .from("catball_redemptions")
      .insert({ ...baseRow, add_points: String(record.points) })).error;

    if (insertErr && insertErr.code === "PGRST204" && /add_points/i.test(insertErr.message || "")) {
      console.warn("add_points 列不存在，改用 points 重试：", insertErr.message);
      insertErr = (await supabase
        .from("catball_redemptions")
        .insert({ ...baseRow, points: record.points })).error;
    }

    if (insertErr) {
      console.error("写入兑换流水失败：", insertErr);
      return new Response(
        JSON.stringify({ success: false, message: "兑换流水记录失败：" + insertErr.message }),
        { status: 500, headers: corsHeaders }
      );
    }

    // 流水写入成功后再核销，避免兑换失败却把码烧掉
    const { data: updated, error: updateErr } = await supabase
      .from("gift_codes")
      .update({ redeemed: true, redeemed_at: now })
      .eq("code", codeKey)
      .eq("redeemed", false)
      .select("code");

    if (updateErr) {
      console.error("核销 gift_codes 失败：", updateErr);
      await supabase.from("catball_redemptions").delete().eq("code", codeKey).eq("request_id", requestId);
      return new Response(
        JSON.stringify({ success: false, message: "兑换失败：" + updateErr.message }),
        { status: 500, headers: corsHeaders }
      );
    }

    if (!updated || updated.length === 0) {
      // 并发情况下已被别人兑换，撤销刚才的流水
      await supabase.from("catball_redemptions").delete().eq("code", codeKey).eq("request_id", requestId);
      return new Response(
        JSON.stringify({ success: false, message: "该礼品码已经兑换过" }),
        { status: 400, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        points: record.points,
        message: `兑换成功，获得 ${record.points} 积分！`,
      }),
      { headers: corsHeaders }
    );
  } catch (e) {
    console.error("全局异常：", e);
    return new Response(
      JSON.stringify({ success: false, message: "服务器异常" }),
      { status: 500, headers: corsHeaders }
    );
  }
});
