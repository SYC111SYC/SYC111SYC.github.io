-- 猫球小站：预览空间独立积分 + 服务端大抽奖
-- 预览积分与主站积分完全分开，但仍然保存在同一个账号行上。

alter table public.catball_profiles
  add column if not exists preview_points bigint not null default 0 check (preview_points >= 0),
  add column if not exists preview_food bigint not null default 0 check (preview_food >= 0),
  add column if not exists preview_inventory jsonb not null default '{}'::jsonb check (jsonb_typeof(preview_inventory) = 'object'),
  add column if not exists preview_revision bigint not null default 0 check (preview_revision >= 0),
  add column if not exists preview_updated_at timestamptz not null default now();

-- 第一次进入预览空间时，把主站当前资产复制一份作为预览初始资产；
-- 之后预览和主站各自变化，互不影响。
create or replace function public.catball_preview_init(
  p_email text
) returns table (
  ok boolean,
  msg text,
  state jsonb,
  revision bigint
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_profile public.catball_profiles%rowtype;
begin
  update public.catball_profiles as profile
    set preview_points = profile.points,
        preview_food = profile.food,
        preview_inventory = profile.inventory,
        preview_revision = 1,
        preview_updated_at = now()
    where profile.email = p_email
      and profile.preview_revision = 0;

  if found then
    select * into v_profile
      from public.catball_profiles as profile
      where profile.email = p_email;
    return query
      select true, '预览存档已初始化',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email;

  if not found then
    return query select false, '账号存档不存在，请先登录主站并同步一次', null::jsonb, 0::bigint;
    return;
  end if;

  return query
    select true, '预览存档已读取',
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.preview_food,
        'points', v_profile.preview_points,
        'inventory', v_profile.preview_inventory
      ),
      v_profile.preview_revision;
end;
$$;

revoke all on function public.catball_preview_init(text) from public, anon, authenticated;
grant execute on function public.catball_preview_init(text) to service_role;

create table if not exists public.catball_lottery_rounds (
  scope text not null check (scope in ('main', 'preview')),
  round_id text not null,
  start_at timestamptz not null,
  draw_at timestamptz not null,
  winning text not null check (winning ~ '^[0-5]{3}$'),
  created_at timestamptz not null default now(),
  primary key (scope, round_id)
);

create table if not exists public.catball_lottery_tickets (
  id uuid primary key default gen_random_uuid(),
  scope text not null check (scope in ('main', 'preview')),
  email text not null,
  round_id text not null,
  number text not null check (number ~ '^[0-5]{3}$'),
  request_id uuid,
  created_at timestamptz not null default now(),
  tier text check (tier in ('special', 'first', 'second', 'third', 'participation')),
  matched integer check (matched between 0 and 3),
  reward integer check (reward >= 0),
  settled_at timestamptz,
  constraint catball_lottery_ticket_round_fk
    foreign key (scope, round_id)
    references public.catball_lottery_rounds (scope, round_id)
    on delete cascade
);

alter table public.catball_lottery_tickets
add column if not exists request_id uuid;

create index if not exists catball_lottery_tickets_user_idx
  on public.catball_lottery_tickets (scope, email, round_id, created_at);

create unique index if not exists catball_lottery_tickets_request_idx
on public.catball_lottery_tickets (scope, email, round_id, request_id)
where request_id is not null;

alter table public.catball_lottery_rounds enable row level security;
alter table public.catball_lottery_tickets enable row level security;

grant select, insert, update, delete on table public.catball_lottery_rounds to service_role;
grant select, insert, update, delete on table public.catball_lottery_tickets to service_role;

drop policy if exists "catball_lottery_rounds_service_role_all" on public.catball_lottery_rounds;
create policy "catball_lottery_rounds_service_role_all"
  on public.catball_lottery_rounds
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "catball_lottery_tickets_service_role_all" on public.catball_lottery_tickets;
create policy "catball_lottery_tickets_service_role_all"
  on public.catball_lottery_tickets
  for all
  to service_role
  using (true)
  with check (true);

-- 预览抽奖投注：在同一事务里锁账号、扣预览积分、写票据。
create or replace function public.catball_preview_lottery_buy(
  p_email text,
  p_round_id text,
  p_number text,
  p_request_id uuid
) returns table (
  ok boolean,
  msg text,
  state jsonb,
  revision bigint,
  ticket_id uuid
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_profile public.catball_profiles%rowtype;
  v_round public.catball_lottery_rounds%rowtype;
  v_existing_ticket public.catball_lottery_tickets%rowtype;
  v_ticket_id uuid;
begin
  if p_number is null or p_number !~ '^[0-5]{3}$' then
    return query select false, '号码必须是三位 0~5 的数字', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  if p_request_id is null then
    return query select false, '抽奖请求编号无效', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email
    for update;

  if not found then
    return query select false, '账号存档不存在，请先登录主站并同步一次', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  select * into v_existing_ticket
    from public.catball_lottery_tickets as ticket
    where ticket.scope = 'preview'
      and ticket.email = p_email
      and ticket.round_id = p_round_id
      and ticket.request_id = p_request_id;

  if found then
    if v_existing_ticket.number <> p_number then
      return query
        select false, '同一抽奖请求不能更改号码',
          jsonb_build_object(
            'petName', v_profile.pet_name,
            'food', v_profile.preview_food,
            'points', v_profile.preview_points,
            'inventory', v_profile.preview_inventory
          ),
          v_profile.preview_revision,
          null::uuid;
      return;
    end if;

    return query
      select true, '该请求已处理',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision,
        v_existing_ticket.id;
    return;
  end if;

  if v_profile.preview_revision = 0 then
    return query select false, '预览存档尚未初始化，请刷新页面后重试', null::jsonb, 0::bigint, null::uuid;
    return;
  end if;

  select * into v_round
    from public.catball_lottery_rounds as r
    where r.scope = 'preview'
      and r.round_id = p_round_id;

  if not found then
    return query select false, '本期抽奖尚未开始', null::jsonb, v_profile.preview_revision, null::uuid;
    return;
  end if;

  if now() < v_round.start_at then
    return query select false, '本期抽奖尚未开始', null::jsonb, v_profile.preview_revision, null::uuid;
    return;
  end if;

  if now() >= v_round.draw_at then
    return query select false, '本期已经截止，不能再投注', null::jsonb, v_profile.preview_revision, null::uuid;
    return;
  end if;

  if v_profile.preview_points < 100 then
    return query
      select false, '预览积分不足，本次需要 100 积分',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision,
        null::uuid;
    return;
  end if;

  insert into public.catball_lottery_tickets (scope, email, round_id, number, request_id)
  values ('preview', p_email, p_round_id, p_number, p_request_id)
  returning id into v_ticket_id;

  update public.catball_profiles as profile
    set preview_points = profile.preview_points - 100,
        preview_revision = profile.preview_revision + 1,
        preview_updated_at = now()
    where profile.email = p_email;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email;

  return query
    select true, '投注成功：' || p_number,
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.preview_food,
        'points', v_profile.preview_points,
        'inventory', v_profile.preview_inventory
      ),
      v_profile.preview_revision,
      v_ticket_id;
end;
$$;

revoke all on function public.catball_preview_lottery_buy(text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.catball_preview_lottery_buy(text, text, text, uuid) to service_role;

-- 预览抽奖结算：只结算该账号尚未结算的票据，重复调用不会重复发奖。
create or replace function public.catball_preview_lottery_settle(
  p_email text,
  p_round_id text
) returns table (
  ok boolean,
  msg text,
  state jsonb,
  revision bigint,
  settled_count integer,
  total_reward bigint
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_profile public.catball_profiles%rowtype;
  v_round public.catball_lottery_rounds%rowtype;
  v_ticket public.catball_lottery_tickets%rowtype;
  v_matched integer;
  v_tier text;
  v_reward integer;
  v_special boolean := false;
  v_lamp_days integer := 0;
  v_total bigint := 0;
  v_count integer := 0;
  v_inventory jsonb;
begin
  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email
    for update;

  if not found then
    return query select false, '账号存档不存在', null::jsonb, 0::bigint, 0, 0::bigint;
    return;
  end if;

  select * into v_round
    from public.catball_lottery_rounds as r
    where r.scope = 'preview'
      and r.round_id = p_round_id;

  if not found then
    return query select false, '本期抽奖不存在', null::jsonb, v_profile.preview_revision, 0, 0::bigint;
    return;
  end if;

  if now() < v_round.draw_at then
    return query
      select true, '本期尚未开奖',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision, 0, 0::bigint;
    return;
  end if;

  for v_ticket in
    select *
      from public.catball_lottery_tickets as ticket
      where ticket.scope = 'preview'
        and ticket.email = p_email
        and ticket.round_id = p_round_id
        and ticket.settled_at is null
      order by ticket.created_at
  loop
    v_matched :=
      (case when substr(v_ticket.number, 1, 1) = substr(v_round.winning, 1, 1) then 1 else 0 end) +
      (case when substr(v_ticket.number, 2, 1) = substr(v_round.winning, 2, 1) then 1 else 0 end) +
      (case when substr(v_ticket.number, 3, 1) = substr(v_round.winning, 3, 1) then 1 else 0 end);

    if v_matched = 3 then
      v_tier := 'special';
      v_reward := 600;
      v_special := true;
      v_lamp_days := v_lamp_days + 1;
    elsif v_matched = 2 then
      v_tier := 'first';
      v_reward := 400;
      v_lamp_days := v_lamp_days + 1;
    elsif v_matched = 1 and substr(v_ticket.number, 3, 1) = substr(v_round.winning, 3, 1) then
      v_tier := 'second';
      v_reward := 180;
    elsif v_matched = 1 then
      v_tier := 'third';
      v_reward := 60;
    else
      v_tier := 'participation';
      v_reward := 10;
    end if;

    update public.catball_lottery_tickets as ticket
      set tier = v_tier,
          matched = v_matched,
          reward = v_reward,
          settled_at = now()
      where ticket.id = v_ticket.id;

    v_total := v_total + v_reward;
    v_count := v_count + 1;
  end loop;

  if v_count > 0 then
    v_inventory := coalesce(v_profile.preview_inventory, '{}'::jsonb);
    if v_special or v_lamp_days > 0 then
      v_inventory := jsonb_set(
        v_inventory,
        '{luckyPermanent}',
        to_jsonb(v_special or (v_inventory->'luckyPermanent' = 'true'::jsonb)),
        true
      );
      v_inventory := jsonb_set(
        v_inventory,
        '{luckyUntil}',
        to_jsonb(greatest(
          coalesce((v_inventory->>'luckyUntil')::bigint, 0),
          (extract(epoch from now()) * 1000)::bigint
            + (v_lamp_days::bigint * 10::bigint * 86400000::bigint)
        )),
        true
      );
      if coalesce(v_inventory->>'equipped', '') = '' then
        v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('lucky'::text), true);
      end if;
    end if;

    update public.catball_profiles as profile
      set preview_points = profile.preview_points + v_total,
          preview_inventory = v_inventory,
          preview_revision = profile.preview_revision + 1,
          preview_updated_at = now()
      where profile.email = p_email;

    select * into v_profile
      from public.catball_profiles as profile
      where profile.email = p_email;
  end if;

  return query
    select true, '结算完成',
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.preview_food,
        'points', v_profile.preview_points,
        'inventory', v_profile.preview_inventory
      ),
      v_profile.preview_revision,
      v_count,
      v_total;
end;
$$;

revoke all on function public.catball_preview_lottery_settle(text, text) from public, anon, authenticated;
grant execute on function public.catball_preview_lottery_settle(text, text) to service_role;

create table if not exists public.catball_preview_economy_activity (
  email text primary key references public.catball_profiles(email) on delete cascade,
  feed_date date,
  post_food_date date,
  checkin_date date,
  checkin_streak integer not null default 0 check (checkin_streak >= 0),
  sold_date date,
  sold_count integer not null default 0 check (sold_count >= 0)
);

create table if not exists public.catball_preview_economy_actions (
  email text not null references public.catball_profiles(email) on delete cascade,
  request_id uuid not null,
  action text not null,
  payload jsonb not null default '{}'::jsonb,
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (email, request_id)
);

alter table public.catball_preview_economy_activity enable row level security;
alter table public.catball_preview_economy_actions enable row level security;

grant select, insert, update, delete on table public.catball_preview_economy_activity to service_role;
grant select, insert, update, delete on table public.catball_preview_economy_actions to service_role;

drop policy if exists "catball_preview_economy_activity_service_role_all"
  on public.catball_preview_economy_activity;
create policy "catball_preview_economy_activity_service_role_all"
  on public.catball_preview_economy_activity
  for all to service_role using (true) with check (true);

drop policy if exists "catball_preview_economy_actions_service_role_all"
  on public.catball_preview_economy_actions;
create policy "catball_preview_economy_actions_service_role_all"
  on public.catball_preview_economy_actions
  for all to service_role using (true) with check (true);

create or replace function public.catball_preview_economy_action(
  p_email text,
  p_action text,
  p_payload jsonb,
  p_request_id uuid
) returns table (
  ok boolean,
  msg text,
  state jsonb,
  revision bigint,
  result jsonb
)
language plpgsql
security definer
set search_path = public
as $$
#variable_conflict use_column
declare
  v_profile public.catball_profiles%rowtype;
  v_activity public.catball_preview_economy_activity%rowtype;
  v_existing public.catball_preview_economy_actions%rowtype;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_inventory jsonb;
  v_points bigint;
  v_food bigint;
  v_now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  v_today date := (now() at time zone 'Asia/Shanghai')::date;
  v_cost bigint := 0;
  v_amount integer := 0;
  v_product text;
  v_item text;
  v_roll double precision;
  v_reward integer := 0;
  v_label text := '';
  v_ingot_active boolean := false;
  v_streak integer := 0;
  v_result jsonb := '{}'::jsonb;
begin
  if p_request_id is null or p_action not in (
    'shop-buy', 'shop-draw', 'sell-food', 'equip', 'feed', 'post-food', 'daily-checkin'
  ) then
    return query select false, '预览经济操作无效', null::jsonb, 0::bigint, '{}'::jsonb;
    return;
  end if;

  if jsonb_typeof(v_payload) <> 'object' then
    return query select false, '预览经济操作参数无效', null::jsonb, 0::bigint, '{}'::jsonb;
    return;
  end if;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email
    for update;

  if not found then
    return query select false, '账号存档不存在，请先登录主站并同步一次', null::jsonb, 0::bigint, '{}'::jsonb;
    return;
  end if;

  if v_profile.preview_revision = 0 then
    return query
      select false, '预览存档尚未初始化，请刷新页面后重试',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision, '{}'::jsonb;
    return;
  end if;

  select * into v_existing
    from public.catball_preview_economy_actions as saved_action
    where saved_action.email = p_email and saved_action.request_id = p_request_id;

  if found then
    if v_existing.action <> p_action or v_existing.payload <> v_payload then
      return query
        select false, '同一请求编号不能用于不同的预览经济操作',
          jsonb_build_object(
            'petName', v_profile.pet_name,
            'food', v_profile.preview_food,
            'points', v_profile.preview_points,
            'inventory', v_profile.preview_inventory
          ),
          v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    return query
      select true, '该请求已处理',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.preview_food,
          'points', v_profile.preview_points,
          'inventory', v_profile.preview_inventory
        ),
        v_profile.preview_revision, v_existing.result;
    return;
  end if;

  insert into public.catball_preview_economy_activity (email)
    values (p_email) on conflict (email) do nothing;
  select * into v_activity
    from public.catball_preview_economy_activity as activity
    where activity.email = p_email
    for update;

  v_inventory := coalesce(v_profile.preview_inventory, '{}'::jsonb);
  v_points := v_profile.preview_points;
  v_food := v_profile.preview_food;

  if p_action in ('shop-buy', 'shop-draw') then
    v_product := v_payload->>'product';
    v_cost := case v_product
      when 'food' then 15
      when 'sign' then 25
      when 'scooter' then 70
      when 'brush' then 70
      when 'speedPotion' then 30
      when 'ingot' then 80
      when 'glasses' then 20
      when 'magnifier' then 150
      when 'vip' then 120
      when 'lotteryBasic' then 20
      when 'lotteryAdvanced' then 45
      else -1
    end;
    if v_cost < 0 or
       (p_action = 'shop-draw' and v_product not in ('lotteryBasic', 'lotteryAdvanced')) or
       (p_action = 'shop-buy' and v_product in ('lotteryBasic', 'lotteryAdvanced')) then
      return query select false, '无法识别该商品', null::jsonb, v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;

    if v_product = 'brush' and (v_inventory->'brushOwned') = 'true'::jsonb then
      v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('brush'::text), true);
      v_result := jsonb_build_object('message', '你已拥有画笔，已自动装备。');
    else
      if v_points < v_cost then
        return query
          select false, '预览积分不足',
            jsonb_build_object(
              'petName', v_profile.pet_name,
              'food', v_profile.preview_food,
              'points', v_profile.preview_points,
              'inventory', v_profile.preview_inventory
            ),
            v_profile.preview_revision, '{}'::jsonb;
        return;
      end if;
      v_points := v_points - v_cost;

      if p_action = 'shop-draw' then
        v_roll := random() * 100;
        v_ingot_active := coalesce(v_inventory->>'equipped', '') = 'ingot'
          and case when (v_inventory->>'ingotUntil') ~ '^[0-9]+$'
            then (v_inventory->>'ingotUntil')::bigint > v_now_ms else false end;
        if v_ingot_active then
          if v_roll < 2.6 then
            v_reward := case when v_product = 'lotteryAdvanced' then 400 else 170 end;
            v_label := '特等奖';
          elsif v_roll < 13 then
            v_reward := case when v_product = 'lotteryAdvanced' then 120 else 45 end;
            v_label := '一等奖';
          elsif v_roll < 32.5 then
            v_reward := case when v_product = 'lotteryAdvanced' then 60 else 25 end;
            v_label := '二等奖';
          elsif v_roll < 92.5 then
            v_reward := case when v_product = 'lotteryAdvanced' then 30 else 14 end;
            v_label := '三等奖';
          else
            v_label := '未中奖';
          end if;
        else
          if v_roll < 2 then
            v_reward := case when v_product = 'lotteryAdvanced' then 400 else 170 end;
            v_label := '特等奖';
          elsif v_roll < 10 then
            v_reward := case when v_product = 'lotteryAdvanced' then 120 else 45 end;
            v_label := '一等奖';
          elsif v_roll < 25 then
            v_reward := case when v_product = 'lotteryAdvanced' then 60 else 25 end;
            v_label := '二等奖';
          elsif v_roll < 85 then
            v_reward := case when v_product = 'lotteryAdvanced' then 30 else 14 end;
            v_label := '三等奖';
          else
            v_label := '未中奖';
          end if;
        end if;
        v_points := v_points + v_reward;
        v_result := jsonb_build_object(
          'reward', v_reward,
          'label', v_label,
          'message', v_label || '！' ||
            case when v_reward > 0 then '获得 ' || v_reward || ' 积分。' else '下次好运！' end ||
            case when v_ingot_active then '元宝加成生效。' else '' end
        );
      else
        case v_product
          when 'food' then
            v_food := v_food + 1;
            v_result := jsonb_build_object('message', '购买成功：猫粮 +1。');
          when 'sign' then
            v_inventory := jsonb_set(v_inventory, '{signUntil}',
              to_jsonb(greatest(case when (v_inventory->>'signUntil') ~ '^[0-9]+$' then (v_inventory->>'signUntil')::bigint else 0 end, v_now_ms) + 1296000000), true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('sign'::text), true);
          when 'scooter' then
            v_inventory := jsonb_set(v_inventory, '{scooterUntil}',
              to_jsonb(greatest(case when (v_inventory->>'scooterUntil') ~ '^[0-9]+$' then (v_inventory->>'scooterUntil')::bigint else 0 end, v_now_ms) + 1296000000), true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('scooter'::text), true);
          when 'speedPotion' then
            v_inventory := jsonb_set(v_inventory, '{speedPotionUntil}',
              to_jsonb(greatest(case when (v_inventory->>'speedPotionUntil') ~ '^[0-9]+$' then (v_inventory->>'speedPotionUntil')::bigint else 0 end, v_now_ms) + 300000), true);
          when 'ingot' then
            v_inventory := jsonb_set(v_inventory, '{ingotUntil}',
              to_jsonb(greatest(case when (v_inventory->>'ingotUntil') ~ '^[0-9]+$' then (v_inventory->>'ingotUntil')::bigint else 0 end, v_now_ms) + 1296000000), true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('ingot'::text), true);
          when 'glasses' then
            v_inventory := jsonb_set(v_inventory, '{glassesUntil}',
              to_jsonb(greatest(case when (v_inventory->>'glassesUntil') ~ '^[0-9]+$' then (v_inventory->>'glassesUntil')::bigint else 0 end, v_now_ms) + 1296000000), true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('glasses'::text), true);
          when 'magnifier' then
            v_inventory := jsonb_set(v_inventory, '{magnifierUntil}',
              to_jsonb(greatest(case when (v_inventory->>'magnifierUntil') ~ '^[0-9]+$' then (v_inventory->>'magnifierUntil')::bigint else 0 end, v_now_ms) + 259200000), true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('magnifier'::text), true);
          when 'brush' then
            v_inventory := jsonb_set(v_inventory, '{brushOwned}', 'true'::jsonb, true);
            v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb('brush'::text), true);
          when 'vip' then
            v_inventory := jsonb_set(v_inventory, '{vipUntil}',
              to_jsonb(greatest(case when (v_inventory->>'vipUntil') ~ '^[0-9]+$' then (v_inventory->>'vipUntil')::bigint else 0 end, v_now_ms) + 604800000), true);
        end case;
        if v_product <> 'food' then
          v_result := jsonb_build_object('message',
            case v_product
              when 'vip' then 'VIP 已开通。'
              when 'speedPotion' then '速度药水已生效。'
              when 'brush' then '购买成功：画笔已装备。'
              else '购买成功，饰品已自动装备。'
            end);
        end if;
      end if;
    end if;
  elsif p_action = 'sell-food' then
    if jsonb_typeof(v_payload->'amount') is distinct from 'number'
       or (v_payload->>'amount') not in ('1', '2', '3') then
      return query select false, '出售数量无效', null::jsonb, v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    v_amount := (v_payload->>'amount')::integer;
    if v_activity.sold_date is distinct from v_today then
      v_activity.sold_count := 0;
    end if;
    if v_amount < 1 or v_amount > 3 - v_activity.sold_count or v_food < v_amount then
      return query
        select false, '猫粮不足或今日出售上限已用完',
          jsonb_build_object(
            'petName', v_profile.pet_name,
            'food', v_profile.preview_food,
            'points', v_profile.preview_points,
            'inventory', v_profile.preview_inventory
          ),
          v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    v_food := v_food - v_amount;
    v_points := v_points + v_amount * 8;
    v_activity.sold_date := v_today;
    v_activity.sold_count := v_activity.sold_count + v_amount;
    v_result := jsonb_build_object(
      'message', '已出售 ' || v_amount || ' 份猫粮，获得 ' || (v_amount * 8) || ' 积分。',
      'soldDate', v_today,
      'soldCount', v_activity.sold_count
    );
  elsif p_action = 'equip' then
    v_item := coalesce(v_payload->>'item', '');
    if v_item <> '' and not (
      (v_item = 'sign' and case when (v_inventory->>'signUntil') ~ '^[0-9]+$' then (v_inventory->>'signUntil')::bigint > v_now_ms else false end) or
      (v_item = 'scooter' and case when (v_inventory->>'scooterUntil') ~ '^[0-9]+$' then (v_inventory->>'scooterUntil')::bigint > v_now_ms else false end) or
      (v_item = 'ingot' and case when (v_inventory->>'ingotUntil') ~ '^[0-9]+$' then (v_inventory->>'ingotUntil')::bigint > v_now_ms else false end) or
      (v_item = 'glasses' and case when (v_inventory->>'glassesUntil') ~ '^[0-9]+$' then (v_inventory->>'glassesUntil')::bigint > v_now_ms else false end) or
      (v_item = 'magnifier' and case when (v_inventory->>'magnifierUntil') ~ '^[0-9]+$' then (v_inventory->>'magnifierUntil')::bigint > v_now_ms else false end) or
      (v_item = 'lucky' and ((v_inventory->'luckyPermanent') = 'true'::jsonb or
        case when (v_inventory->>'luckyUntil') ~ '^[0-9]+$' then (v_inventory->>'luckyUntil')::bigint > v_now_ms else false end)) or
      (v_item = 'brush' and (v_inventory->'brushOwned') = 'true'::jsonb)
    ) then
      return query select false, '该装扮未拥有或已过期', null::jsonb, v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    v_inventory := jsonb_set(v_inventory, '{equipped}', to_jsonb(v_item), true);
    v_result := jsonb_build_object('message', case when v_item = '' then '已卸下饰品。' else '装扮已更换。' end);
  elsif p_action = 'feed' then
    if not (case when (v_inventory->>'vipUntil') ~ '^[0-9]+$' then (v_inventory->>'vipUntil')::bigint > v_now_ms else false end) then
      if v_activity.feed_date = v_today then
        return query select false, '我今天已经吃过啦，明天再来~',
          jsonb_build_object('petName', v_profile.pet_name, 'food', v_food, 'points', v_points, 'inventory', v_inventory),
          v_profile.preview_revision, '{}'::jsonb;
        return;
      end if;
      if v_food < 4 then
        return query select false, '猫粮不足，需要 4 份才能喂猫',
          jsonb_build_object('petName', v_profile.pet_name, 'food', v_food, 'points', v_points, 'inventory', v_inventory),
          v_profile.preview_revision, '{}'::jsonb;
        return;
      end if;
      v_food := v_food - 4;
      v_activity.feed_date := v_today;
    end if;
    v_result := jsonb_build_object(
      'message', '喂食成功',
      'vipFree', case when (v_inventory->>'vipUntil') ~ '^[0-9]+$' then (v_inventory->>'vipUntil')::bigint > v_now_ms else false end
    );
  elsif p_action = 'post-food' then
    if v_activity.post_food_date = v_today then
      return query select false, '今日文章奖励已领取',
        jsonb_build_object('petName', v_profile.pet_name, 'food', v_food, 'points', v_points, 'inventory', v_inventory),
        v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    v_food := v_food + 1;
    v_activity.post_food_date := v_today;
    v_result := jsonb_build_object('message', '阅读文章奖励：猫粮 +1。');
  elsif p_action = 'daily-checkin' then
    if v_activity.checkin_date = v_today then
      return query select false, '今天已经签到过了',
        jsonb_build_object('petName', v_profile.pet_name, 'food', v_food, 'points', v_points, 'inventory', v_inventory),
        v_profile.preview_revision, '{}'::jsonb;
      return;
    end if;
    if v_activity.checkin_date = v_today - 1 then
      v_streak := v_activity.checkin_streak + 1;
    else
      v_streak := 1;
    end if;
    if v_streak > 3 then
      v_reward := floor(v_streak * 0.5)::integer;
      v_points := v_points + v_reward;
    end if;
    v_activity.checkin_date := v_today;
    v_activity.checkin_streak := v_streak;
    v_result := jsonb_build_object('streak', v_streak, 'reward', v_reward,
      'message', case when v_reward > 0 then '连续签到 ' || v_streak || ' 天，获得 ' || v_reward || ' 积分！' else '签到成功！' end);
  end if;

  update public.catball_profiles as profile
    set preview_points = v_points,
        preview_food = v_food,
        preview_inventory = v_inventory,
        preview_revision = profile.preview_revision + 1,
        preview_updated_at = now()
    where profile.email = p_email;

  update public.catball_preview_economy_activity as activity
    set feed_date = v_activity.feed_date,
        post_food_date = v_activity.post_food_date,
        checkin_date = v_activity.checkin_date,
        checkin_streak = v_activity.checkin_streak,
        sold_date = v_activity.sold_date,
        sold_count = v_activity.sold_count
    where activity.email = p_email;

  insert into public.catball_preview_economy_actions (email, request_id, action, payload, result)
    values (p_email, p_request_id, p_action, v_payload, v_result);

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email;

  return query
    select true, '预览经济操作已完成',
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.preview_food,
        'points', v_profile.preview_points,
        'inventory', v_profile.preview_inventory
      ),
      v_profile.preview_revision, v_result;
end;
$$;

revoke all on function public.catball_preview_economy_action(text, text, jsonb, uuid)
  from public, anon, authenticated;
grant execute on function public.catball_preview_economy_action(text, text, jsonb, uuid)
  to service_role;

notify pgrst, 'reload schema';
