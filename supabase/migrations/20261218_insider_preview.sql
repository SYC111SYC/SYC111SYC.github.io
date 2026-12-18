-- 猫球小站：Insider 身份、申请审核、/preview 访问开关
alter table public.catball_profiles
  add column if not exists is_insider boolean not null default false;
alter table public.catball_profiles
  add column if not exists insider_at timestamptz;

create index if not exists catball_profiles_insider_idx
  on public.catball_profiles (is_insider, insider_at desc);

create table if not exists public.catball_insider_applications (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  message text not null default '' check (char_length(message) <= 500),
  status text not null default 'pending' check (status in ('pending', 'rejected')),
  review_note text not null default '' check (char_length(review_note) <= 200),
  created_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by text
);

-- 同一邮箱只能有一条待审核申请；审核通过后由数据库函数直接删除，节省空间。
create unique index if not exists catball_insider_pending_unique
  on public.catball_insider_applications (email)
  where status = 'pending';

create index if not exists catball_insider_applications_time_idx
  on public.catball_insider_applications (status, created_at desc);

create table if not exists public.catball_site_settings (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by text
);

insert into public.catball_site_settings (key, value)
values ('insider_preview', '{"enabled": false}'::jsonb)
on conflict (key) do nothing;

alter table public.catball_insider_applications enable row level security;
alter table public.catball_site_settings enable row level security;

-- 只允许 Edge Function 使用 service_role 读写，浏览器不能直接访问。
grant select, insert, update, delete on table public.catball_insider_applications to service_role;
grant select, insert, update, delete on table public.catball_site_settings to service_role;
grant select, insert, update, delete on table public.catball_profiles to service_role;

drop policy if exists "catball_insider_applications_service_role_all" on public.catball_insider_applications;
create policy "catball_insider_applications_service_role_all"
  on public.catball_insider_applications
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "catball_site_settings_service_role_all" on public.catball_site_settings;
create policy "catball_site_settings_service_role_all"
  on public.catball_site_settings
  for all
  to service_role
  using (true)
  with check (true);

-- 审核通过：在同一事务里标记账号、删除申请（不会保留已通过的申请记录）。
create or replace function public.catball_insider_approve(
  p_id uuid,
  p_actor text,
  p_note text default ''
) returns table (
  ok boolean,
  msg text,
  email text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_app public.catball_insider_applications%rowtype;
begin
  select * into v_app
    from public.catball_insider_applications as app
    where app.id = p_id
    for update;

  if not found then
    return query select false, '申请不存在或已被处理', null::text;
    return;
  end if;
  if v_app.status <> 'pending' then
    return query select false, '这条申请已经处理过了', v_app.email;
    return;
  end if;

  insert into public.catball_profiles (email, is_insider, insider_at, updated_at)
  values (v_app.email, true, now(), now())
  on conflict (email) do update
    set is_insider = true,
        insider_at = now(),
        updated_at = now();

  delete from public.catball_insider_applications
    where email = v_app.email and status = 'pending';

  return query select true, '已通过 Insider 申请', v_app.email;
end;
$$;

grant execute on function public.catball_insider_approve(uuid, text, text) to service_role;

notify pgrst, 'reload schema';
