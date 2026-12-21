-- 猫球小站：题目悬赏
-- 依赖：public.catball_profiles（email / points / revision）
--       public.catball_memberships（tier / expires_at）
-- 权限：站长（由 Edge Function 校验 CATBALL_ADMIN_EMAILS）或 Pro / Ultimate 会员可出题。
-- 积分：出题时先从出题人扣除悬赏，答对后转给第一个答对的人；关闭未解答的题会原路退回。
-- 安全：题目答案只存在本表，RLS 不开放 anon/authenticated，只有 Edge Function 的 service_role 能读取。

-- ---------------------------------------------------------------------------
-- 1) 数据表
-- ---------------------------------------------------------------------------
create table if not exists public.catball_problems (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  answer text not null,
  answer_normalized text not null,
  bounty bigint not null,
  creator_email text not null,
  creator_name text not null default '猫球',
  status text not null default 'open',
  winner_email text,
  winner_name text,
  created_at timestamptz not null default now(),
  solved_at timestamptz,
  closed_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint catball_problems_title_len check (char_length(title) between 1 and 80),
  constraint catball_problems_desc_len check (char_length(description) <= 2000),
  constraint catball_problems_answer_len check (char_length(answer) between 1 and 500),
  constraint catball_problems_answer_norm_len check (char_length(answer_normalized) between 1 and 600),
  constraint catball_problems_bounty_range check (bounty between 1 and 100000),
  constraint catball_problems_status check (status in ('open', 'solved', 'closed'))
);

create index if not exists catball_problems_created_idx
  on public.catball_problems (created_at desc);

create index if not exists catball_problems_open_idx
  on public.catball_problems (status, created_at desc);

create index if not exists catball_problems_creator_idx
  on public.catball_problems (creator_email, created_at desc);

create table if not exists public.catball_problem_submissions (
  id uuid primary key default gen_random_uuid(),
  problem_id uuid not null references public.catball_problems(id) on delete cascade,
  solver_email text not null,
  solver_name text not null default '猫球',
  answer text not null,
  is_correct boolean not null default false,
  created_at timestamptz not null default now(),
  constraint catball_problem_submissions_answer_len check (char_length(answer) between 1 and 1000),
  constraint catball_problem_submissions_once unique (problem_id, solver_email)
);

create index if not exists catball_problem_submissions_solver_idx
  on public.catball_problem_submissions (solver_email, created_at desc);

create index if not exists catball_problem_submissions_problem_idx
  on public.catball_problem_submissions (problem_id, created_at asc);

alter table public.catball_problems enable row level security;
alter table public.catball_problem_submissions enable row level security;

grant select, insert, update, delete on table public.catball_problems to service_role;
grant select, insert, update, delete on table public.catball_problem_submissions to service_role;

drop policy if exists "catball_problems_service_role_all" on public.catball_problems;
create policy "catball_problems_service_role_all"
  on public.catball_problems for all to service_role
  using (true) with check (true);

drop policy if exists "catball_problem_submissions_service_role_all" on public.catball_problem_submissions;
create policy "catball_problem_submissions_service_role_all"
  on public.catball_problem_submissions for all to service_role
  using (true) with check (true);

-- ---------------------------------------------------------------------------
-- 2) 出题：校验会员 / 站长，原子扣除悬赏积分并写入题目
-- ---------------------------------------------------------------------------
drop function if exists public.catball_problem_create(text, text, text, text, text, bigint, boolean, text);

create or replace function public.catball_problem_create(
  p_email text,
  p_title text,
  p_description text,
  p_answer text,
  p_answer_normalized text,
  p_bounty bigint,
  p_is_admin boolean,
  p_display_name text
) returns table (
  ok boolean,
  code text,
  msg text,
  state jsonb,
  revision bigint,
  problem_id uuid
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
  v_answer text := btrim(coalesce(p_answer, ''));
  v_answer_norm text := btrim(coalesce(p_answer_normalized, ''));
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), '猫球'), 16);
  v_profile public.catball_profiles%rowtype;
  v_membership public.catball_memberships%rowtype;
  v_problem_id uuid := gen_random_uuid();
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_title) < 1 or char_length(v_title) > 80 then
    return query select false, 'INVALID_TITLE', '标题需要 1~80 个字符', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_description) < 1 or char_length(v_description) > 2000 then
    return query select false, 'INVALID_DESCRIPTION', '题目描述需要 1~2000 个字符', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_answer) < 1 or char_length(v_answer) > 500 then
    return query select false, 'INVALID_ANSWER', '答案需要 1~500 个字符', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if char_length(v_answer_norm) < 1 or char_length(v_answer_norm) > 600 then
    return query select false, 'INVALID_ANSWER', '答案格式不正确', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;
  if p_bounty is null or p_bounty < 1 or p_bounty > 100000 then
    return query select false, 'INVALID_BOUNTY', '悬赏积分需在 1~100000 之间', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  if not coalesce(p_is_admin, false) then
    select * into v_membership
      from public.catball_memberships as membership
      where membership.email = v_email;
    if not found
      or v_membership.tier not in ('pro', 'ultimate')
      or v_membership.expires_at <= now() then
      return query select false, 'MEMBERSHIP_REQUIRED',
        '只有 Pro / Ultimate 会员或站长可以出题', null::jsonb, 0::bigint, null::uuid;
      return;
    end if;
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
      format('积分不足：悬赏需要 %s 积分，当前只有 %s 积分', p_bounty, v_profile.points),
      null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  update public.catball_profiles as profile
    set points = profile.points - p_bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_email
    returning * into v_profile;

  insert into public.catball_problems (
    id, title, description, answer, answer_normalized, bounty,
    creator_email, creator_name, status
  ) values (
    v_problem_id, v_title, v_description, v_answer, v_answer_norm, p_bounty,
    v_email, v_name, 'open'
  );

  return query select true, 'OK',
    format('悬赏已发布，已从你的积分中扣除 %s 分', p_bounty),
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory
    ),
    v_profile.revision,
    v_problem_id;
end;
$$;

revoke all on function public.catball_problem_create(text, text, text, text, text, bigint, boolean, text) from public, anon, authenticated;
grant execute on function public.catball_problem_create(text, text, text, text, text, bigint, boolean, text) to service_role;

-- ---------------------------------------------------------------------------
-- 3) 提交答案：第一个答对者拿走悬赏；每题每个账号只能提交一次
-- ---------------------------------------------------------------------------
drop function if exists public.catball_problem_submit(text, uuid, text, text, text);

create or replace function public.catball_problem_submit(
  p_email text,
  p_problem_id uuid,
  p_answer text,
  p_answer_normalized text,
  p_display_name text
) returns table (
  ok boolean,
  code text,
  msg text,
  correct boolean,
  bounty bigint,
  answer text,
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
  v_answer text := btrim(coalesce(p_answer, ''));
  v_answer_norm text := btrim(coalesce(p_answer_normalized, ''));
  v_name text := left(coalesce(nullif(btrim(p_display_name), ''), '猫球'), 16);
  v_problem public.catball_problems%rowtype;
  v_profile public.catball_profiles%rowtype;
  v_existing public.catball_problem_submissions%rowtype;
  v_is_correct boolean;
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if char_length(v_answer) < 1 or char_length(v_answer) > 1000 then
    return query select false, 'INVALID_ANSWER', '提交的答案需要 1~1000 个字符', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if char_length(v_answer_norm) < 1 or char_length(v_answer_norm) > 1200 then
    return query select false, 'INVALID_ANSWER', '答案格式不正确', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_problem
    from public.catball_problems as problem
    where problem.id = p_problem_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这道题不存在或已被删除', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;
  if v_problem.creator_email = v_email then
    return query select false, 'OWN_PROBLEM', '不能提交自己发布的题目', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_existing
    from public.catball_problem_submissions as submission
    where submission.problem_id = v_problem.id
      and submission.solver_email = v_email;
  if found then
    return query select false, 'ALREADY_SUBMITTED', '你已经提交过这道题的答案，每题只有一次机会',
      v_existing.is_correct,
      case when v_existing.is_correct then v_problem.bounty else 0::bigint end,
      case when v_problem.status = 'solved' then v_problem.answer else null::text end,
      v_problem.winner_name,
      null::jsonb, 0::bigint;
    return;
  end if;

  if v_problem.status = 'solved' then
    return query select false, 'NOT_OPEN', '这道题已经被解答，悬赏已发放', false, 0::bigint,
      v_problem.answer, v_problem.winner_name, null::jsonb, 0::bigint;
    return;
  end if;
  if v_problem.status = 'closed' then
    return query select false, 'NOT_OPEN', '这道悬赏已经关闭', false, 0::bigint,
      null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = v_email
    for update;
  if not found then
    return query select false, 'PROFILE_REQUIRED', '云端存档尚未建立，请刷新主页后再试', false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  v_is_correct := (v_answer_norm = v_problem.answer_normalized);

  insert into public.catball_problem_submissions (
    problem_id, solver_email, solver_name, answer, is_correct
  ) values (
    v_problem.id, v_email, v_name, v_answer, v_is_correct
  );

  if not v_is_correct then
    return query select true, 'WRONG', '答案不正确，本题的提交机会已用完',
      false, 0::bigint, null::text, null::text, null::jsonb, 0::bigint;
    return;
  end if;

  update public.catball_problems as problem
    set status = 'solved',
        winner_email = v_email,
        winner_name = v_name,
        solved_at = now(),
        updated_at = now()
    where problem.id = v_problem.id;

  update public.catball_profiles as profile
    set points = profile.points + v_problem.bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_email
    returning * into v_profile;

  return query select true, 'CORRECT',
    format('答对了！悬赏 %s 积分已到账', v_problem.bounty),
    true, v_problem.bounty, v_problem.answer, v_name,
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory
    ),
    v_profile.revision;
end;
$$;

revoke all on function public.catball_problem_submit(text, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.catball_problem_submit(text, uuid, text, text, text) to service_role;

-- ---------------------------------------------------------------------------
-- 4) 关闭未解答悬赏：出题人或站长可关闭，悬赏积分退回出题人
-- ---------------------------------------------------------------------------
drop function if exists public.catball_problem_close(text, uuid, boolean);

create or replace function public.catball_problem_close(
  p_email text,
  p_problem_id uuid,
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
  v_problem public.catball_problems%rowtype;
  v_profile public.catball_profiles%rowtype;
begin
  if v_email = '' or position('@' in v_email) <= 1 then
    return query select false, 'UNAUTHORIZED', '登录状态无效', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;

  select * into v_problem
    from public.catball_problems as problem
    where problem.id = p_problem_id
    for update;

  if not found then
    return query select false, 'NOT_FOUND', '这道题不存在或已被删除', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;
  if v_problem.status <> 'open' then
    return query select false, 'NOT_OPEN', '只有尚未解答的悬赏可以关闭', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;
  if v_problem.creator_email <> v_email and not coalesce(p_is_admin, false) then
    return query select false, 'FORBIDDEN', '只有出题人或站长可以关闭这道悬赏', 0::bigint, null::jsonb, 0::bigint;
    return;
  end if;

  update public.catball_problems as problem
    set status = 'closed',
        closed_at = now(),
        updated_at = now()
    where problem.id = v_problem.id;

  update public.catball_profiles as profile
    set points = profile.points + v_problem.bounty,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_problem.creator_email
    returning * into v_profile;

  if not found then
    return query select true, 'OK', '悬赏已关闭', v_problem.bounty, null::jsonb, 0::bigint;
    return;
  end if;

  return query select true, 'OK',
    format('悬赏已关闭，%s 积分已退还给%s', v_problem.bounty,
      case when v_problem.creator_email = v_email then '你' else '出题人' end),
    v_problem.bounty,
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory
    ),
    v_profile.revision;
end;
$$;

revoke all on function public.catball_problem_close(text, uuid, boolean) from public, anon, authenticated;
grant execute on function public.catball_problem_close(text, uuid, boolean) to service_role;

notify pgrst, 'reload schema';
