-- 在 Supabase Dashboard → SQL Editor 中整段执行。
-- 房间的写入全部走 security definer 函数，避免浏览器直接改任意秒数。
-- last_tick_at 用于：暂停期间不计时、同一秒内重复 tick 只扣一次、标签页被节流后按实际流逝秒数补扣。

create extension if not exists pgcrypto;

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique,
  client_name text not null default '',
  voice_id text,
  system_prompt text,
  avatar_url text,
  total_seconds integer not null check (total_seconds >= 0),
  remaining_seconds integer not null check (remaining_seconds >= 0),
  status text not null default 'pending' check (status in ('pending', 'active', 'paused', 'ended')),
  created_at timestamptz not null default now(),
  last_tick_at timestamptz
);

-- 已存在旧表时补齐亲人语音配置列（留空则回落到服务端环境默认值）。
alter table public.rooms add column if not exists voice_id text;
alter table public.rooms add column if not exists system_prompt text;
alter table public.rooms add column if not exists avatar_url text;
-- 客户专属记忆与特殊经历：后台创建房间时填写，通话时注入大模型上下文。
alter table public.rooms add column if not exists memories text;

-- D-ID 数字人已下线，删除旧的 agent_id 列。
alter table public.rooms drop column if exists agent_id;

create index if not exists rooms_created_at_idx on public.rooms (created_at desc);

alter table public.rooms replica identity full;

alter table public.rooms enable row level security;

revoke all on public.rooms from public, anon, authenticated;
grant select on public.rooms to anon, authenticated;

drop policy if exists "rooms_select_public" on public.rooms;
create policy "rooms_select_public"
  on public.rooms
  for select
  to anon, authenticated
  using (true);

-- 旧的三参数 / 四参数版本已被六参数版本取代，先删除避免重载歧义。
drop function if exists public.create_room(text, text, integer);
drop function if exists public.create_room(text, text, integer, text);
-- 六参数版本升级为七参数版本（新增 p_memories），一并删除避免重载歧义。
drop function if exists public.create_room(text, text, integer, text, text, text);

create or replace function public.create_room(
  p_room_code text,
  p_client_name text,
  p_total_seconds integer,
  p_voice_id text default null,
  p_system_prompt text default null,
  p_avatar_url text default null,
  p_memories text default null
)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
begin
  if p_room_code is null or p_room_code !~ '^[A-Z0-9]{8}$' then
    raise exception 'invalid room code';
  end if;
  if p_total_seconds is null or p_total_seconds < 1 or p_total_seconds > 604800 then
    raise exception 'invalid duration';
  end if;

  insert into public.rooms (
    room_code,
    client_name,
    total_seconds,
    remaining_seconds,
    status,
    voice_id,
    system_prompt,
    avatar_url,
    memories
  )
  values (
    p_room_code,
    coalesce(nullif(btrim(p_client_name), ''), '未命名客户'),
    p_total_seconds,
    p_total_seconds,
    'pending',
    nullif(btrim(coalesce(p_voice_id, '')), ''),
    nullif(btrim(coalesce(p_system_prompt, '')), ''),
    nullif(btrim(coalesce(p_avatar_url, '')), ''),
    nullif(btrim(coalesce(p_memories, '')), '')
  )
  returning * into r;

  return r;
end;
$$;

create or replace function public.activate_room(p_room_code text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
begin
  update public.rooms
  set status = 'active',
      last_tick_at = null
  where room_code = p_room_code
    and status = 'pending'
    and remaining_seconds > 0
  returning * into r;

  if r.id is null then
    select * into r from public.rooms where room_code = p_room_code;
  end if;

  return r;
end;
$$;

create or replace function public.tick_room(p_room_code text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
  v_step integer;
begin
  select * into r
  from public.rooms
  where room_code = p_room_code
  for update;

  if r.id is null then
    return null;
  end if;

  if r.status <> 'active' then
    return r;
  end if;

  if r.remaining_seconds <= 0 then
    update public.rooms
    set status = 'ended',
        last_tick_at = null
    where id = r.id
      and status = 'active'
    returning * into r;
    return r;
  end if;

  if r.last_tick_at is not null
     and clock_timestamp() - r.last_tick_at < interval '800 milliseconds' then
    return r;
  end if;

  if r.last_tick_at is null then
    v_step := 1;
  else
    v_step := greatest(1, floor(extract(epoch from (clock_timestamp() - r.last_tick_at)))::integer);
  end if;

  v_step := least(v_step, r.remaining_seconds);

  update public.rooms
  set remaining_seconds = remaining_seconds - v_step,
      last_tick_at = clock_timestamp(),
      status = case when remaining_seconds - v_step <= 0 then 'ended' else status end
  where id = r.id
  returning * into r;

  return r;
end;
$$;

create or replace function public.admin_toggle_pause(p_room_code text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
begin
  update public.rooms
  set status = case
        when status = 'paused' then 'active'
        when status in ('pending', 'active') then 'paused'
        else status
      end,
      last_tick_at = null
  where room_code = p_room_code
    and status in ('pending', 'active', 'paused')
  returning * into r;

  if r.id is null then
    select * into r from public.rooms where room_code = p_room_code;
  end if;

  return r;
end;
$$;

create or replace function public.admin_add_minute(p_room_code text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
begin
  update public.rooms
  set remaining_seconds = remaining_seconds + 60,
      total_seconds = total_seconds + 60
  where room_code = p_room_code
    and status <> 'ended'
  returning * into r;

  if r.id is null then
    select * into r from public.rooms where room_code = p_room_code;
  end if;

  return r;
end;
$$;

create or replace function public.admin_end_room(p_room_code text)
returns public.rooms
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.rooms;
begin
  update public.rooms
  set status = 'ended',
      last_tick_at = null
  where room_code = p_room_code
    and status <> 'ended'
  returning * into r;

  if r.id is null then
    select * into r from public.rooms where room_code = p_room_code;
  end if;

  return r;
end;
$$;

revoke all on function public.create_room(text, text, integer, text, text, text, text) from public;
revoke all on function public.activate_room(text) from public;
revoke all on function public.tick_room(text) from public;
revoke all on function public.admin_toggle_pause(text) from public;
revoke all on function public.admin_add_minute(text) from public;
revoke all on function public.admin_end_room(text) from public;

grant execute on function public.create_room(text, text, integer, text, text, text, text) to anon, authenticated;
grant execute on function public.activate_room(text) to anon, authenticated;
grant execute on function public.tick_room(text) to anon, authenticated;
grant execute on function public.admin_toggle_pause(text) to anon, authenticated;
grant execute on function public.admin_add_minute(text) to anon, authenticated;
grant execute on function public.admin_end_room(text) to anon, authenticated;

do $$
begin
  if not exists (
    select 1
    from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'rooms'
  ) then
    alter publication supabase_realtime add table public.rooms;
  end if;
end $$;

notify pgrst, 'reload schema';
