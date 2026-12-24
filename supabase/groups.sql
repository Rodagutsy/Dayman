-- Dayman: study groups. Run this once in the Supabase SQL Editor.
-- Running it again is safe and keeps all groups.
-- The app never touches these tables directly. Everything goes through the
-- functions below, which check who is asking.

create table if not exists public.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 40),
  goal_hours int not null default 10 check (goal_hours between 1 and 60),
  code text not null unique,
  owner_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create table if not exists public.group_members (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  joined_at timestamptz not null default clock_timestamp(),
  primary key (group_id, user_id)
);
create index if not exists idx_group_members_user on public.group_members (user_id);
-- The rest of a running plan, so members still show as focusing while their
-- phone is locked: [{"f": true, "s": start, "e": end}] in epoch milliseconds.
create table if not exists public.study_status (
  user_id uuid primary key references auth.users(id) on delete cascade,
  plan jsonb not null default '[]',
  updated_at timestamptz not null default now()
);
create table if not exists public.study_days (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  minutes int not null default 0 check (minutes between 0 and 960),
  primary key (user_id, day)
);
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.study_status enable row level security;
alter table public.study_days enable row level security;
revoke all on public.groups, public.group_members, public.study_status, public.study_days from anon, authenticated;

-- ------------------------------------------------------------ helpers (private)
create or replace function public.dm_me() returns uuid
language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null then raise exception 'signed_out'; end if;
  return auth.uid();
end $$;

create or replace function public.dm_week() returns date
language sql stable set search_path = '' as $$
  select date_trunc('week', now() at time zone 'Africa/Lagos')::date
$$;

create or replace function public.dm_code() returns text
language sql volatile set search_path = '' as $$
  -- no 0, O, 1, I or L, which people mix up
  select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789',
           1 + (get_byte(decode(replace(gen_random_uuid()::text, '-', ''), 'hex'), 0) % 31), 1), '')
    from generate_series(1, 8)
$$;

-- What someone is doing now: 'focus', 'break' or 'idle', and seconds left.
create or replace function public.dm_state(p_user uuid, out state text, out secs int)
language plpgsql stable security definer set search_path = '' as $$
declare v_now bigint := floor(extract(epoch from now()) * 1000); v jsonb;
begin
  select a into v from public.study_status s, jsonb_array_elements(s.plan) a
   where s.user_id = p_user and (a->>'s')::bigint <= v_now and (a->>'e')::bigint > v_now limit 1;
  if v is null then state := 'idle'; secs := 0;
  else
    state := case when (v->>'f')::boolean then 'focus' else 'break' end;
    secs := ((v->>'e')::bigint - v_now) / 1000;
  end if;
end $$;

-- Everyone in a group with their minutes for one week, best first.
create or replace function public.dm_board(p_group uuid, p_week date)
returns table (user_id uuid, name text, minutes int, place int, state text, secs int, joined_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select m.user_id, coalesce(nullif(trim(p.display_name), ''), 'Member'), t.minutes,
         rank() over (order by t.minutes desc)::int, st.state, st.secs, m.joined_at
    from public.group_members m
    left join public.profiles p on p.id = m.user_id
   cross join lateral (select coalesce(sum(d.minutes), 0)::int as minutes from public.study_days d
                        where d.user_id = m.user_id and d.day between p_week and p_week + 6) t
   cross join lateral public.dm_state(m.user_id) st
   where m.group_id = p_group
$$;

create or replace function public.dm_member(p_group uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.group_members where group_id = p_group and user_id = public.dm_me()) then
    raise exception 'not_member';
  end if;
end $$;

create or replace function public.dm_owner(p_group uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.groups where id = p_group and owner_id = public.dm_me()) then
    raise exception 'not_owner';
  end if;
end $$;

-- When the creator leaves, the longest-standing member takes over. An empty
-- group is removed.
create or replace function public.dm_after_leave() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_next uuid;
begin
  select user_id into v_next from public.group_members where group_id = old.group_id order by joined_at limit 1;
  if v_next is null then delete from public.groups where id = old.group_id;
  else
    update public.groups set owner_id = v_next
     where id = old.group_id and (owner_id is null or owner_id = old.user_id);
  end if;
  return null;
end $$;
create or replace trigger dm_group_left after delete on public.group_members
  for each row execute function public.dm_after_leave();

-- ------------------------------------------------------------ what the app calls
create or replace function public.create_group(p_name text, p_goal int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.dm_me(); v_name text := left(trim(regexp_replace(p_name, '\s+', ' ', 'g')), 40); v public.groups;
begin
  if coalesce(v_name, '') = '' then raise exception 'no_name'; end if;
  perform pg_advisory_xact_lock(hashtext(v_me::text));
  if (select count(*) from public.group_members where user_id = v_me) >= 5 then raise exception 'too_many_groups'; end if;
  insert into public.groups (name, goal_hours, code, owner_id)
  values (v_name, least(60, greatest(1, coalesce(p_goal, 10))), public.dm_code(), v_me) returning * into v;
  insert into public.group_members (group_id, user_id) values (v.id, v_me);
  return jsonb_build_object('id', v.id, 'name', v.name, 'code', v.code);
end $$;

-- Shown to anyone who opens an invitation, before they have an account. It gives
-- first letters only, no names.
create or replace function public.group_preview(p_code text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v public.groups;
begin
  select * into v from public.groups where code = upper(p_code);
  if v.id is null then return null; end if;
  return (select jsonb_build_object('name', v.name, 'members', count(*),
            'focusing', count(*) filter (where b.state = 'focus'),
            'faces', (select jsonb_agg(jsonb_build_object('i', upper(left(f.name, 1)), 's', f.state))
                        from (select * from public.dm_board(v.id, public.dm_week())
                               order by (state = 'focus') desc, (state = 'break') desc, joined_at limit 5) f))
            from public.dm_board(v.id, public.dm_week()) b);
end $$;

create or replace function public.join_group(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.dm_me(); v public.groups;
begin
  perform pg_advisory_xact_lock(hashtext(v_me::text));
  select * into v from public.groups where code = upper(p_code) for update;
  if v.id is null then raise exception 'expired'; end if;
  if not exists (select 1 from public.group_members where group_id = v.id and user_id = v_me) then
    if (select count(*) from public.group_members where group_id = v.id) >= 50 then raise exception 'full'; end if;
    if (select count(*) from public.group_members where user_id = v_me) >= 5 then raise exception 'too_many_groups'; end if;
    insert into public.group_members (group_id, user_id) values (v.id, v_me);
  end if;
  return jsonb_build_object('id', v.id, 'name', v.name);
end $$;

create or replace function public.my_groups() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.g order by x.joined_at), '[]'::jsonb) from (
    select m.joined_at, jsonb_build_object('id', g.id, 'name', g.name,
      'members', (select count(*) from public.group_members c where c.group_id = g.id),
      'focusing', (select count(*) from public.dm_board(g.id, public.dm_week()) b where b.state = 'focus'),
      'place', (select b.place from public.dm_board(g.id, public.dm_week()) b where b.user_id = m.user_id),
      'minutes', (select b.minutes from public.dm_board(g.id, public.dm_week()) b where b.user_id = m.user_id),
      'faces', (select jsonb_agg(jsonb_build_object('i', upper(left(f.name, 1)), 's', f.state))
                  from (select * from public.dm_board(g.id, public.dm_week())
                         order by (state = 'focus') desc, (state = 'break') desc, minutes desc, joined_at limit 5) f)) as g
      from public.group_members m join public.groups g on g.id = m.group_id
     where m.user_id = public.dm_me()) x
$$;

create or replace function public.group_page(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v public.groups; v_me uuid := public.dm_me();
begin
  perform public.dm_member(p_group);
  select * into v from public.groups where id = p_group;
  return jsonb_build_object('id', v.id, 'name', v.name, 'goal', v.goal_hours, 'code', v.code, 'owner', v.owner_id = v_me,
    'last_week', exists (select 1 from public.dm_board(p_group, public.dm_week() - 7) where minutes > 0),
    'members', (select jsonb_agg(jsonb_build_object('id', b.user_id, 'name', b.name, 'minutes', b.minutes, 'place', b.place,
        'state', b.state, 'secs', b.secs, 'me', b.user_id = v_me, 'owner', coalesce(b.user_id = v.owner_id, false),
        'ago', (select (now() at time zone 'Africa/Lagos')::date - max(d.day) from public.study_days d
                 where d.user_id = b.user_id and d.minutes > 0)) order by b.place, b.joined_at)
      from public.dm_board(p_group, public.dm_week()) b));
end $$;

create or replace function public.group_last_week(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_week date := public.dm_week() - 7; v_me uuid := public.dm_me();
begin
  perform public.dm_member(p_group);
  return jsonb_build_object('name', (select name from public.groups where id = p_group),
    'start', v_week, 'end', v_week + 6,
    'me', (select jsonb_build_object('name', b.name, 'minutes', b.minutes, 'place', b.place)
             from public.dm_board(p_group, v_week) b where b.user_id = v_me),
    'top', (select jsonb_agg(jsonb_build_object('name', t.name, 'minutes', t.minutes, 'place', t.place, 'me', t.user_id = v_me)
                             order by t.place, t.joined_at)
              from (select * from public.dm_board(p_group, v_week) where minutes > 0 order by place, joined_at limit 3) t));
end $$;

create or replace function public.edit_group(p_group uuid, p_name text, p_goal int) returns void
language plpgsql security definer set search_path = '' as $$
declare v_name text := left(trim(regexp_replace(p_name, '\s+', ' ', 'g')), 40);
begin
  perform public.dm_owner(p_group);
  if coalesce(v_name, '') = '' then raise exception 'no_name'; end if;
  update public.groups set name = v_name, goal_hours = least(60, greatest(1, coalesce(p_goal, goal_hours))) where id = p_group;
end $$;

create or replace function public.new_group_code(p_group uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  perform public.dm_owner(p_group);
  update public.groups set code = public.dm_code() where id = p_group returning code into v;
  return v;
end $$;

create or replace function public.leave_group(p_group uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.group_members where group_id = p_group and user_id = public.dm_me()
$$;

create or replace function public.remove_member(p_group uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_owner(p_group);
  if p_user = public.dm_me() then raise exception 'use_leave'; end if;
  delete from public.group_members where group_id = p_group and user_id = p_user;
end $$;

-- The app reports the person's own days (totals, not additions) and the rest of
-- the running plan as offsets from now, so a wrong phone clock does not matter.
create or replace function public.save_study(p_days jsonb, p_plan jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.dm_me(); v_now bigint := floor(extract(epoch from clock_timestamp()) * 1000);
  v_today date := (now() at time zone 'Africa/Lagos')::date;
begin
  if jsonb_typeof(p_days) is distinct from 'array' or jsonb_array_length(p_days) > 31
     or jsonb_typeof(p_plan) is distinct from 'array' or jsonb_array_length(p_plan) > 200 then
    raise exception 'invalid';
  end if;
  insert into public.study_days (user_id, day, minutes)
  select v_me, (d->>'d')::date, max(least(960, greatest(0, (d->>'m')::int)))
    from jsonb_array_elements(p_days) d
   where (d->>'d')::date between v_today - 31 and v_today + 1
   group by (d->>'d')::date
  on conflict (user_id, day) do update set minutes = excluded.minutes;
  insert into public.study_status (user_id, plan, updated_at)
  values (v_me, (select coalesce(jsonb_agg(jsonb_build_object('f', (a->>'f')::boolean,
                    's', v_now + (a->>'s')::bigint, 'e', v_now + (a->>'e')::bigint)), '[]'::jsonb)
                   from jsonb_array_elements(p_plan) a where (a->>'e')::bigint between 0 and 172800000), now())
  on conflict (user_id) do update set plan = excluded.plan, updated_at = now();
end $$;

-- ------------------------------------------------------------ who may call what
revoke execute on function public.dm_me(), public.dm_week(), public.dm_code(), public.dm_state(uuid),
  public.dm_board(uuid, date), public.dm_member(uuid), public.dm_owner(uuid), public.dm_after_leave(),
  public.create_group(text, int), public.group_preview(text), public.join_group(text), public.my_groups(),
  public.group_page(uuid), public.group_last_week(uuid), public.edit_group(uuid, text, int), public.new_group_code(uuid),
  public.leave_group(uuid), public.remove_member(uuid, uuid), public.save_study(jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_group(text, int), public.join_group(text), public.my_groups(),
  public.group_page(uuid), public.group_last_week(uuid), public.edit_group(uuid, text, int), public.new_group_code(uuid),
  public.leave_group(uuid), public.remove_member(uuid, uuid), public.save_study(jsonb, jsonb) to authenticated;
grant execute on function public.group_preview(text) to anon, authenticated;
