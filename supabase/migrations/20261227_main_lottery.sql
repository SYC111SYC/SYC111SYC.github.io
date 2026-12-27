-- 主站每月大抽奖：使用 catball_lottery_rounds / catball_lottery_tickets 的 main scope。
-- 与预览抽奖隔离：主站使用 points / inventory / revision，预览仍使用 preview_* 字段。
-- 投注和结算都在数据库事务内完成，客户端只负责展示服务端返回的状态。
-- 同一账号、同一期次、同一请求只能生成一张注单，防止重复点击重复扣分。
create unique index if not exists catball_lottery_tickets_request_uidx
  on public.catball_lottery_tickets (scope, email, round_id, request_id)
  where request_id is not null;

create or replace function public.catball_main_lottery_buy(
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
    where ticket.scope = 'main'
      and ticket.email = p_email
      and ticket.round_id = p_round_id
      and ticket.request_id = p_request_id;

  if found then
    if v_existing_ticket.number <> p_number then
      return query
        select false, '同一抽奖请求不能更改号码',
          jsonb_build_object(
            'petName', v_profile.pet_name,
            'food', v_profile.food,
            'points', v_profile.points,
            'inventory', v_profile.inventory
          ),
          v_profile.revision,
          null::uuid;
      return;
    end if;

    return query
      select true, '该请求已处理',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.food,
          'points', v_profile.points,
          'inventory', v_profile.inventory
        ),
        v_profile.revision,
        v_existing_ticket.id;
    return;
  end if;

  select * into v_round
    from public.catball_lottery_rounds as r
    where r.scope = 'main'
      and r.round_id = p_round_id;

  if not found then
    return query select false, '本期抽奖尚未开始', null::jsonb, v_profile.revision, null::uuid;
    return;
  end if;

  if now() < v_round.start_at then
    return query select false, '本期抽奖尚未开始', null::jsonb, v_profile.revision, null::uuid;
    return;
  end if;

  if now() >= v_round.draw_at then
    return query select false, '本期已经截止，不能再投注', null::jsonb, v_profile.revision, null::uuid;
    return;
  end if;

  if v_profile.points < 100 then
    return query
      select false, '积分不足，本次需要 100 积分',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.food,
          'points', v_profile.points,
          'inventory', v_profile.inventory
        ),
        v_profile.revision,
        null::uuid;
    return;
  end if;

  insert into public.catball_lottery_tickets (scope, email, round_id, number, request_id)
  values ('main', p_email, p_round_id, p_number, p_request_id)
  returning id into v_ticket_id;

  update public.catball_profiles as profile
    set points = profile.points - 100,
        revision = profile.revision + 1,
        updated_at = now()
    where profile.email = p_email;

  select * into v_profile
    from public.catball_profiles as profile
    where profile.email = p_email;

  return query
    select true, '投注成功：' || p_number,
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.food,
        'points', v_profile.points,
        'inventory', v_profile.inventory
      ),
      v_profile.revision,
      v_ticket_id;
end;
$$;

revoke all on function public.catball_main_lottery_buy(text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.catball_main_lottery_buy(text, text, text, uuid) to service_role;


create or replace function public.catball_main_lottery_settle(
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
    where r.scope = 'main'
      and r.round_id = p_round_id;

  if not found then
    return query select false, '本期抽奖不存在', null::jsonb, v_profile.revision, 0, 0::bigint;
    return;
  end if;

  if now() < v_round.draw_at then
    return query
      select true, '本期尚未开奖',
        jsonb_build_object(
          'petName', v_profile.pet_name,
          'food', v_profile.food,
          'points', v_profile.points,
          'inventory', v_profile.inventory
        ),
        v_profile.revision, 0, 0::bigint;
    return;
  end if;

  for v_ticket in
    select *
      from public.catball_lottery_tickets as ticket
      where ticket.scope = 'main'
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
    v_inventory := coalesce(v_profile.inventory, '{}'::jsonb);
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
      set points = profile.points + v_total,
          inventory = v_inventory,
          revision = profile.revision + 1,
          updated_at = now()
      where profile.email = p_email;

    select * into v_profile
      from public.catball_profiles as profile
      where profile.email = p_email;
  end if;

  return query
    select true, '结算完成',
      jsonb_build_object(
        'petName', v_profile.pet_name,
        'food', v_profile.food,
        'points', v_profile.points,
        'inventory', v_profile.inventory
      ),
      v_profile.revision,
      v_count,
      v_total;
end;
$$;

revoke all on function public.catball_main_lottery_settle(text, text) from public, anon, authenticated;
grant execute on function public.catball_main_lottery_settle(text, text) to service_role;

-- 让 PostgREST 立即识别新函数。
notify pgrst, 'reload schema';
