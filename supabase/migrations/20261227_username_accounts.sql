-- 无邮箱用户名账号 + 绑定邮箱账号签发的激活码
-- 用户名账号使用内部保留邮箱保存云端存档，真实登录标识是 username_key。
-- 激活码按签发邮箱在滚动 7 天内限额：普通 1 个、有效会员 5 个、站长不限。

create table if not exists public.catball_username_accounts (
  username_key text primary key,
  username text not null,
  email text not null unique,
  activated boolean not null default false,
  activation_code_id uuid,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  constraint catball_username_accounts_username_key_check
    check (char_length(username_key) between 3 and 20 and position('@' in username_key) = 0),
  constraint catball_username_accounts_email_check
    check (email ~ '^[^@\s]+@users\.catball\.local$')
);

create table if not exists public.catball_activation_codes (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  issuer_email text not null,
  issuer_name text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by_email text,
  used_by_username text,
  constraint catball_activation_codes_code_check
    check (code ~ '^[A-Z2-9]{8}$')
);

create index if not exists catball_activation_codes_issuer_idx
  on public.catball_activation_codes (issuer_email, created_at desc);

create index if not exists catball_activation_codes_unused_idx
  on public.catball_activation_codes (issuer_email, expires_at)
  where used_at is null;

revoke all on public.catball_username_accounts from anon, authenticated;
revoke all on public.catball_activation_codes from anon, authenticated;
grant select, insert, update, delete on public.catball_username_accounts to service_role;
grant select, insert, update, delete on public.catball_activation_codes to service_role;
alter table public.catball_username_accounts enable row level security;
alter table public.catball_activation_codes enable row level security;

create or replace function public.catball_activation_code_issue(
  p_email text,
  p_code text,
  p_is_admin boolean,
  p_is_member boolean,
  p_issuer_name text
)
returns table (
  ok boolean,
  code text,
  limit_count integer,
  used_count integer,
  remaining_count integer,
  unlimited boolean,
  expires_at timestamptz,
  msg text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_limit integer;
  v_used integer;
  v_expires timestamptz := now() + interval '7 days';
begin
  if v_email = '' or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    return query select false, null::text, 0, 0, 0, false, null::timestamptz, '签发邮箱无效'::text;
    return;
  end if;
  if length(v_code) > 8 and v_code like 'AC%' then v_code := substr(v_code, 3); end if;
  if v_code !~ '^[A-Z2-9]{8}$' then
    return query select false, null::text, 0, 0, 0, false, null::timestamptz, '激活码格式无效'::text;
    return;
  end if;

  -- 同一邮箱的并发签发串行化，避免两个请求同时通过周配额检查。
  perform pg_advisory_xact_lock(hashtext('catball_activation_issue:' || v_email));

  v_limit := case when coalesce(p_is_admin, false) then null when coalesce(p_is_member, false) then 5 else 1 end;

  select count(*) into v_used
  from public.catball_activation_codes c
  where c.issuer_email = v_email
    and c.created_at >= now() - interval '7 days';

  if v_limit is not null and v_used >= v_limit then
    return query select
      false,
      null::text,
      v_limit,
      v_used,
      0,
      false,
      null::timestamptz,
      case when v_limit = 1
        then '本周（滚动 7 天）的 1 个激活码额度已经用完，绑定邮箱账号每周可生成 1 个。'
        else '本周（滚动 7 天）的 5 个激活码额度已经用完，会员每周可生成 5 个。'
      end;
    return;
  end if;

  insert into public.catball_activation_codes (code, issuer_email, issuer_name, expires_at)
  values (v_code, v_email, left(coalesce(p_issuer_name, ''), 80), v_expires);

  return query select
    true,
    v_code,
    coalesce(v_limit, -1),
    v_used + 1,
    case when v_limit is null then -1 else greatest(v_limit - (v_used + 1), 0) end,
    v_limit is null,
    v_expires,
    '激活码已生成'::text;
exception
  when unique_violation then
    return query select false, null::text, 0, 0, 0, false, null::timestamptz, '激活码生成冲突，请重试'::text;
end;
$$;

create or replace function public.catball_username_register(
  p_username text,
  p_username_key text,
  p_email text,
  p_password_hash text,
  p_code text
)
returns table (
  ok boolean,
  email text,
  username text,
  msg text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_username text := trim(coalesce(p_username, ''));
  v_key text := lower(trim(coalesce(p_username_key, '')));
  v_email text := lower(trim(coalesce(p_email, '')));
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  v_code_row public.catball_activation_codes%rowtype;
begin
  if v_username = '' or char_length(v_key) not between 3 and 20 or position('@' in v_key) > 0 then
    return query select false, null::text, null::text, '用户名需为 3~20 个汉字、字母、数字、下划线或短横线'::text;
    return;
  end if;
  if v_email !~ '^[^@\s]+@users\.catball\.local$' then
    return query select false, null::text, null::text, '内部账号标识无效'::text;
    return;
  end if;
  if coalesce(p_password_hash, '') = '' then
    return query select false, null::text, null::text, '密码未设置'::text;
    return;
  end if;
  if length(v_code) > 8 and v_code like 'AC%' then v_code := substr(v_code, 3); end if;
  if v_code !~ '^[A-Z2-9]{8}$' then
    return query select false, null::text, null::text, '激活码格式无效'::text;
    return;
  end if;

  -- 用户名和激活码都串行处理，保证同一个码只能激活一个账号。
  perform pg_advisory_xact_lock(hashtext('catball_username_key:' || v_key));

  select * into v_code_row
  from public.catball_activation_codes c
  where c.code = v_code
  for update;

  if not found then
    return query select false, null::text, null::text, '激活码不存在，请确认后重试'::text;
    return;
  end if;
  if v_code_row.used_at is not null then
    return query select false, null::text, null::text, '这个激活码已经被使用过了'::text;
    return;
  end if;
  if v_code_row.expires_at <= now() then
    return query select false, null::text, null::text, '激活码已过期，请让绑定邮箱账号重新生成'::text;
    return;
  end if;
  if exists (select 1 from public.catball_username_accounts a where a.username_key = v_key) then
    return query select false, null::text, null::text, '这个用户名已经被注册'::text;
    return;
  end if;

  insert into public.catball_username_accounts (
    username_key, username, email, activated, activation_code_id, activated_at
  ) values (
    v_key, v_username, v_email, true, v_code_row.id, now()
  );

  insert into public.user_passwords (email, password_hash)
  values (v_email, p_password_hash);

  update public.catball_activation_codes
  set used_at = now(), used_by_email = v_email, used_by_username = v_username
  where id = v_code_row.id;

  return query select true, v_email, v_username, '账号已激活'::text;
exception
  when unique_violation then
    return query select false, null::text, null::text, '用户名或账号标识已被占用，请换一个用户名'::text;
end;
$$;

revoke all on function public.catball_activation_code_issue(text, text, boolean, boolean, text) from public, anon, authenticated;
revoke all on function public.catball_username_register(text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.catball_activation_code_issue(text, text, boolean, boolean, text) to service_role;
grant execute on function public.catball_username_register(text, text, text, text, text) to service_role;
