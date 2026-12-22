-- 猫球小站：共用账户 PUBLIC
-- 登录名：PUBLIC，密码：123456
-- 站长可在后台开关；共用账户不能评论、申请 Insider、聊天或兑换礼品码。
alter table public.catball_profiles
  add column if not exists is_shared boolean not null default false;

-- 共用账户使用内部邮箱作为主键，前端登录时输入 PUBLIC 即可。
insert into public.catball_profiles (email, pet_name, nickname, is_shared, is_insider)
values ('public@catball.local', 'PUBLIC', 'PUBLIC', true, false)
on conflict (email) do update
  set is_shared = true,
      is_insider = false,
      pet_name = 'PUBLIC',
      nickname = 'PUBLIC';

-- 固定密码 123456；每次执行迁移都会重置回这个密码。
insert into public.user_passwords (email, password_hash)
values (
  'public@catball.local',
  '$2a$10$V66/JQMdsY.MRxULh6mnHuMEqcqWNbELApvW9rXuC03ytSnmyTfBq'
)
on conflict (email) do update
  set password_hash = excluded.password_hash;

insert into public.catball_site_settings (key, value, updated_at)
values (
  'shared_account',
  '{"enabled":true,"username":"PUBLIC","email":"public@catball.local"}'::jsonb,
  now()
)
on conflict (key) do nothing;

-- 共用账户的签到 / 吉运奖励不生成礼品码，直接记入积分。
create table if not exists public.catball_shared_gift_claims (
  id bigserial primary key,
  email text not null,
  kind text not null check (kind in ('fortune', 'sign')),
  claim_key text not null check (char_length(claim_key) between 1 and 40),
  points integer not null check (points > 0),
  created_at timestamptz not null default now(),
  unique (email, kind, claim_key)
);

create index if not exists catball_shared_gift_claims_email_idx
  on public.catball_shared_gift_claims (email, created_at desc);

alter table public.catball_shared_gift_claims enable row level security;
grant select, insert, update, delete on public.catball_shared_gift_claims to service_role;
grant usage, select on sequence public.catball_shared_gift_claims_id_seq to service_role;

drop policy if exists "catball_shared_gift_claims_service_role_all" on public.catball_shared_gift_claims;
create policy "catball_shared_gift_claims_service_role_all"
  on public.catball_shared_gift_claims
  for all
  to service_role
  using (true)
  with check (true);

create or replace function public.catball_shared_gift_claim(
  p_email text,
  p_kind text,
  p_claim_key text,
  p_points integer
) returns table (
  ok boolean,
  msg text,
  awarded integer,
  points bigint,
  revision bigint,
  state jsonb
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_setting jsonb;
  v_email text;
  v_profile public.catball_profiles%rowtype;
begin
  if p_kind not in ('fortune', 'sign') then
    return query select false, '奖励类型不正确', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;
  if p_points is null or p_points <= 0 or p_points > 1000 then
    return query select false, '奖励积分不正确', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;
  if p_claim_key is null or p_claim_key !~ '^[0-9A-Za-z:_-]{1,40}$' then
    return query select false, '奖励日期不正确', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;

  select setting.value into v_setting
    from public.catball_site_settings as setting
    where setting.key = 'shared_account';

  if v_setting is null or coalesce((v_setting ->> 'enabled')::boolean, false) is not true then
    return query select false, '共用账户已被站长关闭', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;

  v_email := lower(coalesce(v_setting ->> 'email', 'public@catball.local'));
  if lower(coalesce(p_email, '')) <> v_email then
    return query select false, '只有共用账户可以使用直接积分奖励', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = v_email
    for update;

  if not found then
    return query select false, '共用账户存档不存在', 0, 0::bigint, 0::bigint, null::jsonb;
    return;
  end if;

  if exists (
    select 1 from public.catball_shared_gift_claims as claim
    where claim.email = v_email
      and claim.kind = p_kind
      and claim.claim_key = p_claim_key
  ) then
    return query select false, '今天已经领取过这个奖励了', 0, v_profile.points::bigint, v_profile.revision::bigint, null::jsonb;
    return;
  end if;

  insert into public.catball_shared_gift_claims (email, kind, claim_key, points)
  values (v_email, p_kind, p_claim_key, p_points);

  update public.catball_profiles as profile
    set points = profile.points + p_points,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = v_email
    returning * into v_profile;

  return query select
    true,
    format('已直接到账 %s 积分', p_points),
    p_points,
    v_profile.points::bigint,
    v_profile.revision::bigint,
    jsonb_build_object(
      'petName', v_profile.pet_name,
      'food', v_profile.food,
      'points', v_profile.points,
      'inventory', v_profile.inventory,
      'isShared', true
    );
end;
$$;

revoke all on function public.catball_shared_gift_claim(text, text, text, integer) from public, anon, authenticated;
grant execute on function public.catball_shared_gift_claim(text, text, text, integer) to service_role;
