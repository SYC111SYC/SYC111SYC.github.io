-- 猫球小站 · MIDI 工坊与谱面社区
-- 2026-12-28
-- 浏览器不接触 service_role；所有读写通过 music-room Edge Function。

create table if not exists public.catball_music_scores (
  id              uuid primary key default gen_random_uuid(),
  owner_email     text        not null,
  owner_name      text        not null default '猫球',
  title           text        not null,
  description     text        not null default '',
  project         jsonb       not null,
  bpm             integer     not null default 120,
  bars            integer     not null default 8,
  track_count     integer     not null default 1,
  note_count      integer     not null default 0,
  shared          boolean     not null default false,
  like_count      integer     not null default 0,
  comment_count   integer     not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  shared_at       timestamptz
);

create index if not exists catball_music_scores_owner_idx
  on public.catball_music_scores (owner_email, updated_at desc);

create index if not exists catball_music_scores_shared_idx
  on public.catball_music_scores (shared, shared_at desc);

create table if not exists public.catball_music_likes (
  id          bigserial primary key,
  score_id    uuid        not null references public.catball_music_scores(id) on delete cascade,
  email       text        not null,
  created_at  timestamptz not null default now(),
  unique (score_id, email)
);

create index if not exists catball_music_likes_score_idx
  on public.catball_music_likes (score_id);

create table if not exists public.catball_music_comments (
  id          bigserial primary key,
  score_id    uuid        not null references public.catball_music_scores(id) on delete cascade,
  email       text        not null,
  author_name text        not null default '猫球',
  body        text        not null,
  created_at  timestamptz not null default now()
);

create index if not exists catball_music_comments_score_idx
  on public.catball_music_comments (score_id, created_at);

alter table public.catball_music_scores enable row level security;
alter table public.catball_music_likes enable row level security;
alter table public.catball_music_comments enable row level security;

grant usage on schema public to service_role;
grant select, insert, update, delete on public.catball_music_scores to service_role;
grant select, insert, update, delete on public.catball_music_likes to service_role;
grant select, insert, update, delete on public.catball_music_comments to service_role;

create or replace function public.catball_music_save(
  p_email       text,
  p_name        text,
  p_score_id    uuid,
  p_title       text,
  p_description text,
  p_project     jsonb,
  p_bpm         integer,
  p_bars        integer,
  p_track_count integer,
  p_note_count  integer,
  p_share       boolean
)
returns table (ok boolean, score_id uuid, msg text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id       uuid;
  v_owner    text;
  v_shared   boolean;
  v_shared_at timestamptz;
  v_count    integer;
begin
  p_email := lower(trim(coalesce(p_email, '')));
  if length(p_email) < 3 or length(p_email) > 254 then
    return query select false, null::uuid, '账号无效'::text;
    return;
  end if;

  if p_score_id is not null then
    select id, owner_email, shared, shared_at
      into v_id, v_owner, v_shared, v_shared_at
      from public.catball_music_scores
     where id = p_score_id;

    if v_id is null then
      return query select false, null::uuid, '谱面不存在'::text;
      return;
    end if;
    if lower(v_owner) <> p_email then
      return query select false, null::uuid, '只能修改自己的谱面'::text;
      return;
    end if;

    update public.catball_music_scores
       set owner_name    = left(coalesce(p_name, owner_name), 24),
           title         = left(coalesce(p_title, title), 80),
           description   = left(coalesce(p_description, description), 500),
           project       = p_project,
           bpm           = greatest(40, least(240, coalesce(p_bpm, bpm))),
           bars          = greatest(1, least(64, coalesce(p_bars, bars))),
           track_count   = greatest(1, least(8, coalesce(p_track_count, track_count))),
           note_count    = greatest(0, coalesce(p_note_count, note_count)),
           shared        = coalesce(p_share, shared),
           shared_at     = case
                             when coalesce(p_share, shared) then coalesce(shared_at, now())
                             else null
                           end,
           updated_at    = now()
     where id = p_score_id;

    return query select true, p_score_id, '已保存'::text;
    return;
  end if;

  select count(*) into v_count
    from public.catball_music_scores
   where lower(owner_email) = p_email;
  if v_count >= 40 then
    return query select false, null::uuid, '云端最多保存 40 份谱面，请先删除旧稿'::text;
    return;
  end if;

  insert into public.catball_music_scores (
    owner_email, owner_name, title, description, project,
    bpm, bars, track_count, note_count, shared, shared_at
  ) values (
    p_email,
    left(coalesce(nullif(trim(p_name), ''), '猫球'), 24),
    left(coalesce(nullif(trim(p_title), ''), '未命名谱面'), 80),
    left(coalesce(p_description, ''), 500),
    p_project,
    greatest(40, least(240, coalesce(p_bpm, 120))),
    greatest(1, least(64, coalesce(p_bars, 8))),
    greatest(1, least(8, coalesce(p_track_count, 1))),
    greatest(0, coalesce(p_note_count, 0)),
    coalesce(p_share, false),
    case when coalesce(p_share, false) then now() else null end
  ) returning id into v_id;

  return query select true, v_id, '已保存'::text;
end;
$$;

create or replace function public.catball_music_toggle_like(
  p_email    text,
  p_score_id uuid
)
returns table (ok boolean, liked boolean, like_count integer, msg text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_liked boolean := false;
  v_count integer := 0;
begin
  p_email := lower(trim(coalesce(p_email, '')));
  if p_email = '' then
    return query select false, false, 0, '请先登录'::text;
    return;
  end if;
  if not exists (select 1 from public.catball_music_scores where id = p_score_id and shared = true) then
    return query select false, false, 0, '谱面不存在或尚未公开'::text;
    return;
  end if;

  if exists (
    select 1 from public.catball_music_likes
     where score_id = p_score_id and lower(email) = p_email
  ) then
    delete from public.catball_music_likes
     where score_id = p_score_id and lower(email) = p_email;
    v_liked := false;
  else
    insert into public.catball_music_likes (score_id, email)
    values (p_score_id, p_email)
    on conflict (score_id, email) do nothing;
    v_liked := true;
  end if;

  select count(*) into v_count
    from public.catball_music_likes
   where score_id = p_score_id;

  update public.catball_music_scores
     set like_count = v_count
   where id = p_score_id;

  return query select true, v_liked, v_count, ''::text;
end;
$$;

create or replace function public.catball_music_add_comment(
  p_email     text,
  p_name      text,
  p_score_id  uuid,
  p_body      text
)
returns table (ok boolean, comment_id bigint, comment_count integer, msg text)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id    bigint;
  v_count integer := 0;
begin
  p_email := lower(trim(coalesce(p_email, '')));
  if p_email = '' then
    return query select false, null::bigint, 0, '请先登录'::text;
    return;
  end if;
  if not exists (select 1 from public.catball_music_scores where id = p_score_id and shared = true) then
    return query select false, null::bigint, 0, '谱面不存在或尚未公开'::text;
    return;
  end if;

  insert into public.catball_music_comments (score_id, email, author_name, body)
  values (
    p_score_id,
    p_email,
    left(coalesce(nullif(trim(p_name), ''), '猫球'), 24),
    left(coalesce(p_body, ''), 500)
  ) returning id into v_id;

  select count(*) into v_count
    from public.catball_music_comments
   where score_id = p_score_id;

  update public.catball_music_scores
     set comment_count = v_count
   where id = p_score_id;

  return query select true, v_id, v_count, ''::text;
end;
$$;

create or replace function public.catball_music_delete(
  p_email    text,
  p_score_id uuid
)
returns table (ok boolean, msg text)
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.catball_music_scores
   where id = p_score_id
     and lower(owner_email) = lower(trim(coalesce(p_email, '')));
  if found then
    return query select true, '已删除'::text;
  else
    return query select false, '谱面不存在或不属于你'::text;
  end if;
end;
$$;

-- 只允许服务端 service_role 调用；浏览器统一走 music-room Edge Function。
revoke all on function public.catball_music_save(text, text, uuid, text, text, jsonb, integer, integer, integer, integer, boolean) from public, anon, authenticated;
revoke all on function public.catball_music_toggle_like(text, uuid) from public, anon, authenticated;
revoke all on function public.catball_music_add_comment(text, text, uuid, text) from public, anon, authenticated;
revoke all on function public.catball_music_delete(text, uuid) from public, anon, authenticated;
grant execute on function public.catball_music_save(text, text, uuid, text, text, jsonb, integer, integer, integer, integer, boolean) to service_role;
grant execute on function public.catball_music_toggle_like(text, uuid) to service_role;
grant execute on function public.catball_music_add_comment(text, text, uuid, text) to service_role;
grant execute on function public.catball_music_delete(text, uuid) to service_role;
