-- 猫球小站：题目悬赏 · 提问与讨论
-- 依赖：public.catball_profiles（email / points / revision）
--
-- 与固定答案悬赏不同：
--   * 任何登录用户都可以提问，不再限制 Pro / Ultimate；
--   * 提问时托管 bounty 积分，任何人（提问者除外）都可以回答；
--   * 所有回答公开，回答下面可以继续评论讨论；
--   * 提问者采纳一个回答后，托管积分转给该回答者；
--   * 没有人被采纳就关闭时，积分退回提问者。
--
-- 安全：三张表只开放给 service_role，浏览器不能直连；所有读写走 problems Edge Function。

-- ---------------------------------------------------------------------------
-- 1) 数据表
-- ---------------------------------------------------------------------------
create table if not exists public.catball_questions (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  bounty bigint not null,
  asker_email text not null,
  asker_name text not null default '猫球',
  status text not null default 'open',
  accepted_answer_id uuid,
  accepted_email text,
  accepted_name text,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  closed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint catball_questions_title_len check (char_length(title) between 1 and 80),
  constraint catball_questions_desc_len check (char_length(description) between 1 and 3000),
  constraint catball_questions_bounty_range check (bounty between 1 and 100000),
  constraint catball_questions_status check (status in ('open', 'accepted', 'closed'))
);

create index if not exists catball_questions_created_idx
  on public.catball_questions (created_at desc);
create index if not exists catball_questions_open_idx
  on public.catball_questions (status, created_at desc);
create index if not exists catball_questions_asker_idx
  on public.catball_questions (asker_email, created_at desc);

create table if not exists public.catball_question_answers (
  id uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.catball_questions(id) on delete cascade,
  author_email text not null,
  author_name text not null default '猫球',
  body text not null,
  is_accepted boolean not null default false,
  created_at timestamptz not null default now(),
  constraint catball_question_answers_body_len check (char_length(body) between 1 and 2000),
  constraint catball_question_answers_once unique (question_id, author_email)
);

create index if not exists catball_question_answers_question_idx
  on public.catball_question_answers (question_id, created_at asc);
create index if not exists catball_question_answers_author_idx
  on public.catball_question_answers (author_email, created_at desc);

create table if not exists public.catball_question_comments (
  id uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.catball_questions(id) on delete cascade,
  answer_id uuid references public.catball_question_answers(id) on delete cascade,
  author_email text not null,
  author_name text not null default '猫球',
  body text not null,
  created_at timestamptz not null default now(),
  constraint catball_question_comments_body_len check (char_length(body) between 1 and 1000)
);

create index if not exists catball_question_comments_question_idx
  on public.catball_question_comments (question_id, created_at asc);
create index if not exists catball_question_comments_answer_idx
  on public.catball_question_comments (answer_id, created_at asc);

alter table public.catball_questions enable row level security;
alter table public.catball_question_answers enable row level security;
alter table public.catball_question_comments enable row level security;

grant select, insert, update, delete on table public.catball_questions to service_role;
grant select, insert, update, delete on table public.catball_question_answers to service_role;
grant select, insert, update, delete on table public.catball_question_comments to service_role;

drop policy if exists "catball_questions_service_role_all" on public.catball_questions;
create policy "catball_questions_service_role_all"
  on public.catball_questions for all to service_role
  using (true) with check (true);

drop policy if exists "catball_question_answers_service_role_all" on public.catball_question_answers;
create policy "catball_question_answers_service_role_all"
  on public.catball_question_answers for all to service_role
  using (true) with check (true);

drop policy if exists "catball_question_comments_service_role_all" on public.catball_question_comments;
create policy "catball_question_comments_service_role_all"
  on public.catball_question_comments for all to service_role
  using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 2) 发起提问：任何有云端存档的用户都可以，积分先托管
-- ---------------------------------------------------------------------------
drop function if exists public.catball_question_create(text, text, text, bigint, text);

create or replace function public.catball_question_create(
  p_email text,
  p_title text,
  p_description text,
  p_bounty bigint,
  p_display_name text
) returns table (
  ok boolean,
  code text,
  msg text,
  state jsonb,
  revision bigint,
  question_id uuid
)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_title text := btrim(coalesce(p_title, ''));
  v_description text := btrim(coalesce(p_description, ''));
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), '猫球'), 16);
  v_profile public.catball_profiles%rowtype;
  v_question_id uuid := gen_random_uuid();
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_title) < 1 or char_length(v_title) > 80 then
    return query select false, 'INVALID_TITLE', '问题标题需要 1~80 个字符', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_description) < 1 or char_length(v_description) > 3000 then
    return query select false, 'INVALID_DESCRIPTION', '问题描述需要 1~3000 个字符', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if p_bounty is null or p_bounty < 1 or p_bounty > 100000 then
    return query select false, 'INVALID_BOUNTY', '提问奖励需在 1~100000 积分之间', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = v_email
    for update;

  if not found then
    return query select false, 'PROFILE_REQUIRED',
      '云端存档尚未建立，请先刷新主页并等待同步完成', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if v_profile.points < p_bounty then
    return query select false, 'POINTS_REQUIRED',
      format('积分不足：提问奖励需要 %s 积分，当前只有 %s 积分', p_bounty, v_profile.points),
      null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  update public.catball_profiles as profile
    set points = profile.points - p_bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_email
    returning * into v_profile;

  insert into public.catball_questions (
    id, title, description, bounty, asker_email, asker_name, status
  ) values (
    v_question_id, v_title, v_description, p_bounty, v_email, v_name, 'open'
  );

  return query select true, 'OK',
    format('提问已发布，已从你的积分中托管 %s 分', p_bounty),
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory
    ),
    v_profile.revision,
    v_question_id;
end;
$$;

revoke all on function public.catball_question_create(text, text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.catball_question_create(text, text, text, bigint, text) to service_role;

-- ---------------------------------------------------------------------------
-- 3) 回答：提问者不能回答自己，每位用户每题一条回答
-- ---------------------------------------------------------------------------
drop function if exists public.catball_question_answer(text, uuid, text, text);

create or replace function public.catball_question_answer(
  p_email text,
  p_question_id uuid,
  p_body text,
  p_display_name text
) returns table (
  ok boolean,
  code text,
  msg text,
  answer_id uuid
)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_body text := btrim(coalesce(p_body, ''));
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), '猫球'), 16);
  v_question public.catball_questions%rowtype;
  v_profile public.catball_profiles%rowtype;
  v_existing public.catball_question_answers%rowtype;
  v_answer_id uuid := gen_random_uuid();
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', null::uuid;
    return;
  end if;
  if char_length(v_body) < 1 or char_length(v_body) > 2000 then
    return query select false, 'INVALID_ANSWER', '回答需要 1~2000 个字符', null::uuid;
    return;
  end if;

  select * into v_question
    from public.catball_questions as question
    where question.id = p_question_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这个问题不存在或已被删除', null::uuid;
    return;
  end if;
  if v_question.asker_email = v_email then
    return query select false, 'OWN_QUESTION', '不能回答自己提出的问题，可以在讨论区补充说明', null::uuid;
    return;
  end if;
  if v_question.status <> 'open' then
    return query select false, 'NOT_OPEN', '这个问题已经结束，不能再提交新回答', null::uuid;
    return;
  end if;

  select * into v_existing
    from public.catball_question_answers as answer
    where answer.question_id = v_question.id
      and answer.author_email = v_email;
  if found then
    return query select false, 'ALREADY_ANSWERED', '你已经回答过这个问题，可以在讨论区继续补充', null::uuid;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = v_email;
  if not found then
    return query select false, 'PROFILE_REQUIRED', '云端存档尚未建立，请刷新主页后再试', null::uuid;
    return;
  end if;

  insert into public.catball_question_answers (
    id, question_id, author_email, author_name, body
  ) values (
    v_answer_id, v_question.id, v_email, v_name, v_body
  );

  return query select true, 'OK', '回答已发布', v_answer_id;
end;
$$;

revoke all on function public.catball_question_answer(text, uuid, text, text) from public, anon, authenticated;
grant execute on function public.catball_question_answer(text, uuid, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- 4) 讨论：可以评论问题本身，也可以评论某条回答
-- ---------------------------------------------------------------------------
drop function if exists public.catball_question_comment(text, uuid, uuid, text, text);

create or replace function public.catball_question_comment(
  p_email text,
  p_question_id uuid,
  p_answer_id uuid,
  p_body text,
  p_display_name text
) returns table (
  ok boolean,
  code text,
  msg text,
  comment_id uuid
)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_body text := btrim(coalesce(p_body, ''));
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), '猫球'), 16);
  v_question public.catball_questions%rowtype;
  v_answer public.catball_question_answers%rowtype;
  v_profile public.catball_profiles%rowtype;
  v_comment_id uuid := gen_random_uuid();
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', null::uuid;
    return;
  end if;
  if char_length(v_body) < 1 or char_length(v_body) > 1000 then
    return query select false, 'INVALID_COMMENT', '讨论内容需要 1~1000 个字符', null::uuid;
    return;
  end if;

  select * into v_question
    from public.catball_questions as question
    where question.id = p_question_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这个问题不存在或已被删除', null::uuid;
    return;
  end if;
  if v_question.status = 'closed' then
    return query select false, 'NOT_OPEN', '这个问题已经关闭，讨论区不再接收新内容', null::uuid;
    return;
  end if;

  if p_answer_id is not null then
    select * into v_answer
      from public.catball_question_answers as answer
      where answer.id = p_answer_id
        and answer.question_id = v_question.id;
    if not found then
      return query select false, 'ANSWER_NOT_FOUND', '要评论的回答不存在', null::uuid;
      return;
    end if;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = v_email;
  if not found then
    return query select false, 'PROFILE_REQUIRED', '云端存档尚未建立，请刷新主页后再试', null::uuid;
    return;
  end if;

  insert into public.catball_question_comments (
    id, question_id, answer_id, author_email, author_name, body
  ) values (
    v_comment_id, v_question.id, p_answer_id, v_email, v_name, v_body
  );

  return query select true, 'OK', '讨论已发布', v_comment_id;
end;
$$;

revoke all on function public.catball_question_comment(text, uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.catball_question_comment(text, uuid, uuid, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- 5) 采纳回答：只有提问者可以采纳，采纳后积分转给回答者
-- ---------------------------------------------------------------------------
drop function if exists public.catball_question_accept(text, uuid, uuid);

create or replace function public.catball_question_accept(
  p_email text,
  p_question_id uuid,
  p_answer_id uuid
) returns table (
  ok boolean,
  code text,
  msg text,
  bounty bigint,
  winner_name text,
  state jsonb,
  revision bigint
)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_question public.catball_questions%rowtype;
  v_answer public.catball_question_answers%rowtype;
  v_asker public.catball_profiles%rowtype;
  v_winner public.catball_profiles%rowtype;
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_question
    from public.catball_questions as question
    where question.id = p_question_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这个问题不存在或已被删除', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if v_question.asker_email <> v_email then
    return query select false, 'FORBIDDEN', '只有提问者可以采纳回答', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if v_question.status <> 'open' then
    return query select false, 'NOT_OPEN', '这个问题已经结束，不能再次采纳', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_answer
    from public.catball_question_answers as answer
    where answer.id = p_answer_id
      and answer.question_id = v_question.id
    for update;

  if not found then
    return query select false, 'ANSWER_NOT_FOUND', '这条回答不存在或不属于这个问题', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if v_answer.author_email = v_email then
    return query select false, 'OWN_ANSWER', '不能采纳自己的回答', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_winner
    from public.catball_profiles as profile
    where profile.email = v_answer.author_email
    for update;
  if not found then
    return query select false, 'PROFILE_REQUIRED', '回答者的云端存档不存在，暂时无法发放奖励', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_asker
    from public.catball_profiles as profile
    where profile.email = v_email
    for update;
  if not found then
    return query select false, 'PROFILE_REQUIRED', '提问者的云端存档不存在，暂时无法完成采纳', 0::bigint, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  update public.catball_question_answers as answer
    set is_accepted = true
    where answer.id = v_answer.id;

  update public.catball_questions as question
    set status = 'accepted',
        accepted_answer_id = v_answer.id,
        accepted_email = v_answer.author_email,
        accepted_name = v_answer.author_name,
        accepted_at = now(),
        updated_at = now()
    where question.id = v_question.id;

  update public.catball_profiles as profile
    set points = profile.points + v_question.bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_answer.author_email
    returning * into v_winner;

  return query select true, 'OK',
    format('已采纳 %s 的回答，%s 积分已发给对方', v_answer.author_name, v_question.bounty),
    v_question.bounty,
    v_answer.author_name,
    jsonb_build_object(
      'petName', v_asker.pet_name,
      'food', v_asker.food,
      'points', v_asker.points,
      'inventory', v_asker.inventory
    ),
    v_asker.revision;
end;
$$;

revoke all on function public.catball_question_accept(text, uuid, uuid) from public, anon, authenticated;
grant execute on function public.catball_question_accept(text, uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- 6) 关闭问题：提问者或站长可关闭；未采纳时退回托管积分
-- ---------------------------------------------------------------------------
drop function if exists public.catball_question_close(text, uuid, boolean);

create or replace function public.catball_question_close(
  p_email text,
  p_question_id uuid,
  p_is_admin boolean
) returns table (
  ok boolean,
  code text,
  msg text,
  refunded bigint,
  state jsonb,
  revision bigint
)
language plpgsql
security definer
set search_path = public
set row_security = off
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_question public.catball_questions%rowtype;
  v_profile public.catball_profiles%rowtype;
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_question
    from public.catball_questions as question
    where question.id = p_question_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这个问题不存在或已被删除', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;
  if v_question.status <> 'open' then
    return query select false, 'NOT_OPEN', '只有尚未采纳回答的问题可以关闭', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;
  if v_question.asker_email <> v_email and not coalesce(p_is_admin, false) then
    return query select false, 'FORBIDDEN', '只有提问者或站长可以关闭这个问题', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;

  update public.catball_questions as question
    set status = 'closed',
        closed_at = now(),
        updated_at = now()
    where question.id = v_question.id;

  update public.catball_profiles as profile
    set points = profile.points + v_question.bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_question.asker_email
    returning * into v_profile;

  if not found then
    return query select true, 'OK', '问题已关闭，提问奖励已退回', v_question.bounty, null::jsonb, 0::bigint;
    return;
  end if;

  -- 站长代替提问者关闭时，不要把提问者的存档状态回传给站长客户端。
  if v_question.asker_email <> v_email then
    return query select true, 'OK',
      format('问题已关闭，%s 积分已退回给提问者', v_question.bounty),
      v_question.bounty,
      null::jsonb,
      0::bigint;
    return;
  end if;

  return query select true, 'OK',
    format('问题已关闭，%s 积分已退回给提问者', v_question.bounty),
    v_question.bounty,
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory
    ),
    v_profile.revision;
end;
$$;

revoke all on function public.catball_question_close(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.catball_question_close(text, uuid, boolean) to service_role;

notify pgrst, 'reload schema';
