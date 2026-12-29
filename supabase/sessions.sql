-- Dayman: group sessions. Run this once in the Supabase SQL Editor, AFTER
-- groups.sql and notifications.sql. If notifications.sql is ever run again, run
-- this file again after it. Running it again is safe and keeps all sessions.

create table if not exists public.group_sessions (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid references auth.users(id) on delete set null,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  minutes int not null check (minutes between 60 and 240),
  tech text not null check (tech in ('pomodoro', '5217', 'deep')),
  repeats boolean not null default false,
  quiet_runs int not null default 0, -- repeats in a row that nobody came to
  created_at timestamptz not null default now()
);
create index if not exists idx_group_sessions on public.group_sessions (group_id, starts_at);
create index if not exists idx_group_sessions_start on public.group_sessions (starts_at);
create table if not exists public.session_members (
  session_id uuid not null references public.group_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  focus text not null default '',
  ready boolean not null default false,
  arrived_at timestamptz,
  left_at timestamptz,
  reminded boolean not null default false,
  result text check (result in ('finished', 'still')),
  learned text not null default '',
  primary key (session_id, user_id)
);
-- One row per block that someone confirmed with "I am here".
create table if not exists public.session_blocks (
  session_id uuid not null references public.group_sessions(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  block int not null,
  minutes int not null,
  primary key (session_id, user_id, block)
);
alter table public.group_sessions enable row level security;
alter table public.session_members enable row level security;
alter table public.session_blocks enable row level security;
revoke all on public.group_sessions, public.session_members, public.session_blocks from anon, authenticated;

-- ------------------------------------------------------------ helpers (private)
-- The shared timetable: focus blocks (n = 1, 2, ...) in seconds from the start.
-- What lies between two blocks is the break.
create or replace function public.dm_blocks(p_minutes int, p_tech text)
returns table (n int, s int, e int) language plpgsql immutable set search_path = '' as $$
declare t int := 0; k int := 0; len int; brk int;
  f int := case p_tech when 'pomodoro' then 25 when '5217' then 52 else 50 end;
begin
  loop
    len := least(f, p_minutes - t);
    exit when len < 10;
    k := k + 1; n := k; s := t * 60; e := (t + len) * 60; return next;
    t := t + len;
    brk := case p_tech when 'pomodoro' then case when k % 4 = 0 then 15 else 5 end when '5217' then 17 else 10 end;
    t := t + brk;
  end loop;
end $$;

-- The group of a session, after checking that the caller belongs to it.
create or replace function public.dm_session(p_session uuid) returns public.group_sessions
language plpgsql stable security definer set search_path = '' as $$
declare v public.group_sessions;
begin
  select * into v from public.group_sessions where id = p_session;
  if v.id is null then raise exception 'no_session'; end if;
  perform public.dm_member(v.group_id);
  return v;
end $$;

-- Repeating sessions: when one ends, the next weekday is planned with the same
-- people. It stops by itself after three in a row that nobody came to.
create or replace function public.dm_roll() returns void
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions; v_local timestamp; v_new uuid; v_quiet int;
begin
  for v in select * from public.group_sessions where repeats and ends_at < now() for update skip locked loop
    update public.group_sessions set repeats = false where id = v.id;
    v_quiet := case when exists (select 1 from public.session_blocks where session_id = v.id) then 0 else v.quiet_runs + 1 end;
    continue when v_quiet >= 3;
    v_local := v.starts_at at time zone 'Africa/Lagos';
    loop
      v_local := v_local + interval '1 day';
      exit when extract(isodow from v_local) < 6 and (v_local at time zone 'Africa/Lagos') > now();
    end loop;
    insert into public.group_sessions (group_id, created_by, starts_at, ends_at, minutes, tech, repeats, quiet_runs)
    values (v.group_id, v.created_by, v_local at time zone 'Africa/Lagos',
            (v_local at time zone 'Africa/Lagos') + (v.ends_at - v.starts_at), v.minutes, v.tech, true, v_quiet)
    returning id into v_new;
    insert into public.session_members (session_id, user_id)
    select v_new, m.user_id from public.session_members m
      join public.group_members g on g.group_id = v.group_id and g.user_id = m.user_id
     where m.session_id = v.id;
  end loop;
end $$;

-- People who leave a group also leave its coming sessions.
create or replace function public.dm_leave_sessions() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.session_members m using public.group_sessions s
   where s.id = m.session_id and s.group_id = old.group_id and m.user_id = old.user_id and s.ends_at > now();
  return null;
end $$;
create or replace trigger dm_group_left_sessions after delete on public.group_members
  for each row execute function public.dm_leave_sessions();

-- What a group is for. It decides the words its members see.
alter table public.groups add column if not exists kind text not null default 'study' check (kind in ('study', 'apply', 'work', 'other'));
create or replace function public.set_group_kind(p_group uuid, p_kind text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_owner(p_group);
  update public.groups set kind = p_kind where id = p_group;
end $$;

create or replace function public.dm_session_json(v public.group_sessions) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('id', v.id, 'group', v.group_id, 'group_name', (select name from public.groups where id = v.group_id),
    'kind', (select kind from public.groups where id = v.group_id),
    'start', floor(extract(epoch from v.starts_at) * 1000)::bigint, 'end', floor(extract(epoch from v.ends_at) * 1000)::bigint,
    'now', floor(extract(epoch from clock_timestamp()) * 1000)::bigint,
    'minutes', v.minutes, 'tech', v.tech, 'repeats', v.repeats,
    'by', (select coalesce(nullif(trim(display_name), ''), 'a member') from public.profiles where id = v.created_by),
    'can_cancel', v.created_by = auth.uid() or exists (select 1 from public.groups where id = v.group_id and owner_id = auth.uid()),
    'blocks', (select jsonb_agg(jsonb_build_object('n', b.n, 's', b.s, 'e', b.e) order by b.n) from public.dm_blocks(v.minutes, v.tech) b),
    'members', coalesce((select jsonb_agg(jsonb_build_object('id', m.user_id, 'me', m.user_id = auth.uid(),
        'name', coalesce(nullif(trim(p.display_name), ''), 'Member'), 'focus', m.focus, 'ready', m.ready,
        'arrived', floor(extract(epoch from m.arrived_at) * 1000)::bigint, 'left', m.left_at is not null,
        'blocks', coalesce((select jsonb_agg(c.block order by c.block) from public.session_blocks c where c.session_id = v.id and c.user_id = m.user_id), '[]'::jsonb),
        'minutes', (select coalesce(sum(c.minutes), 0) from public.session_blocks c where c.session_id = v.id and c.user_id = m.user_id),
        'result', m.result, 'learned', m.learned) order by m.arrived_at nulls last, p.display_name)
      from public.session_members m left join public.profiles p on p.id = m.user_id where m.session_id = v.id), '[]'::jsonb))
$$;

-- ------------------------------------------------------------ what the app calls
-- p_in: milliseconds from now, so a wrong phone clock does not move the session.
create or replace function public.plan_session(p_group uuid, p_in bigint, p_minutes int, p_tech text, p_repeats boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions; v_start timestamptz := date_trunc('minute', now() + make_interval(secs => p_in / 1000.0) + interval '30 seconds');
begin
  perform public.dm_member(p_group);
  if v_start < now() + interval '1 minute' then raise exception 'in_the_past'; end if;
  if v_start > now() + interval '8 days' then raise exception 'too_far'; end if;
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  if (select count(*) from public.group_sessions where group_id = p_group and ends_at > now()) >= 5 then raise exception 'too_many_sessions'; end if;
  insert into public.group_sessions (group_id, created_by, starts_at, ends_at, minutes, tech, repeats)
  values (p_group, public.dm_me(), v_start, v_start + make_interval(secs => (select max(e) from public.dm_blocks(p_minutes, p_tech))),
          p_minutes, p_tech, coalesce(p_repeats, false)) returning * into v;
  return public.dm_session_json(v);
end $$;

create or replace function public.group_sessions(p_group uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_week timestamptz := public.dm_week()::timestamp at time zone 'Africa/Lagos';
begin
  perform public.dm_member(p_group);
  perform public.dm_roll();
  return jsonb_build_object('kind', (select kind from public.groups where id = p_group),
    'next', (select jsonb_agg(public.dm_session_json(s) order by s.starts_at) from public.group_sessions s where s.group_id = p_group and s.ends_at > now()),
    'last', (select s.id from public.group_sessions s where s.group_id = p_group and s.ends_at <= now() and s.ends_at > now() - interval '7 days'
              and exists (select 1 from public.session_blocks b where b.session_id = s.id) order by s.ends_at desc limit 1),
    -- this week: sessions held since each person joined, and those they really came to
    'came', (select jsonb_object_agg(m.user_id, jsonb_build_array(
        (select count(*) from public.group_sessions s where s.group_id = p_group and s.ends_at <= now() and s.starts_at >= greatest(v_week, m.joined_at)
          and exists (select 1 from public.session_blocks b where b.session_id = s.id and b.user_id = m.user_id)),
        (select count(*) from public.group_sessions s where s.group_id = p_group and s.ends_at <= now() and s.starts_at >= greatest(v_week, m.joined_at)
          and exists (select 1 from public.session_blocks b where b.session_id = s.id))))
      from public.group_members m where m.group_id = p_group));
end $$;

create or replace function public.session_page(p_session uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.dm_session_json(public.dm_session(p_session))
$$;

create or replace function public.session_in(p_session uuid, p_focus text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session);
begin
  if v.ends_at < now() then raise exception 'session_over'; end if;
  insert into public.session_members (session_id, user_id, focus)
  values (p_session, public.dm_me(), left(trim(regexp_replace(coalesce(p_focus, ''), '\s+', ' ', 'g')), 120))
  on conflict (session_id, user_id) do update set focus = excluded.focus;
  return public.dm_session_json(v);
end $$;

create or replace function public.session_out(p_session uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_session(p_session);
  delete from public.session_members where session_id = p_session and user_id = public.dm_me() and arrived_at is null;
end $$;

-- Opens five minutes before the start. Coming back after leaving is allowed.
create or replace function public.session_arrive(p_session uuid, p_ready boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session);
begin
  if v.ends_at < now() then raise exception 'session_over'; end if;
  if v.starts_at > now() + interval '5 minutes 10 seconds' then raise exception 'too_early'; end if;
  update public.session_members
     set arrived_at = case when arrived_at is null or left_at is not null then clock_timestamp() else arrived_at end,
         left_at = null, ready = ready or coalesce(p_ready, false)
   where session_id = p_session and user_id = public.dm_me();
  if not found then raise exception 'not_in'; end if;
  return public.dm_session_json(v);
end $$;

create or replace function public.session_leave(p_session uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_session(p_session);
  update public.session_members set left_at = now() where session_id = p_session and user_id = public.dm_me() and arrived_at is not null;
end $$;

-- "I am here": within two minutes of the end of a block. Counts from arrival for
-- someone who came late.
create or replace function public.dm_confirm(p_session uuid, p_block int, p_grace interval) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session); b record; v_arrived timestamptz; v_end timestamptz; v_min int;
begin
  select * into b from public.dm_blocks(v.minutes, v.tech) x where x.n = p_block;
  select arrived_at into v_arrived from public.session_members where session_id = p_session and user_id = public.dm_me() and left_at is null;
  if b.n is null or v_arrived is null then return false; end if;
  v_end := v.starts_at + make_interval(secs => b.e);
  if clock_timestamp() < v_end - interval '5 seconds' or clock_timestamp() > v_end + p_grace + interval '5 seconds' then return false; end if;
  v_min := round(extract(epoch from v_end - greatest(v_arrived, v.starts_at + make_interval(secs => b.s))) / 60);
  if v_min < 1 then return false; end if;
  insert into public.session_blocks (session_id, user_id, block, minutes) values (p_session, public.dm_me(), p_block, v_min)
  on conflict do nothing;
  return true;
end $$;

create or replace function public.session_here(p_session uuid, p_block int) returns boolean
language sql security definer set search_path = '' as $$
  select public.dm_confirm(p_session, p_block, interval '2 minutes')
$$;

-- The last block is confirmed by finishing, with time to write a sentence.
create or replace function public.session_finish(p_session uuid, p_result text, p_learned text, p_here boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session);
begin
  if v.ends_at > clock_timestamp() + interval '5 seconds' then raise exception 'not_over'; end if;
  if v.ends_at < now() - interval '1 day' then raise exception 'session_over'; end if;
  if p_here then perform public.dm_confirm(p_session, (select max(n) from public.dm_blocks(v.minutes, v.tech)), interval '10 minutes'); end if;
  update public.session_members set result = case when p_result in ('finished', 'still') then p_result end,
         learned = left(trim(regexp_replace(coalesce(p_learned, ''), '\s+', ' ', 'g')), 280)
   where session_id = p_session and user_id = public.dm_me() and arrived_at is not null;
  return public.dm_session_json(v);
end $$;

create or replace function public.cancel_session(p_session uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session);
begin
  if v.created_by is distinct from public.dm_me() then perform public.dm_owner(v.group_id); end if;
  if v.starts_at <= now() then raise exception 'started'; end if;
  delete from public.group_sessions where id = p_session;
end $$;

-- ------------------------------------------------------------ who may call what
revoke execute on function public.dm_blocks(int, text), public.dm_session(uuid), public.dm_roll(), public.dm_leave_sessions(),
  public.dm_session_json(public.group_sessions), public.dm_confirm(uuid, int, interval),
  public.plan_session(uuid, bigint, int, text, boolean), public.group_sessions(uuid), public.session_page(uuid),
  public.session_in(uuid, text), public.session_out(uuid), public.session_arrive(uuid, boolean), public.session_leave(uuid),
  public.session_here(uuid, int), public.session_finish(uuid, text, text, boolean), public.cancel_session(uuid), public.set_group_kind(uuid, text)
  from public, anon, authenticated;
grant execute on function public.plan_session(uuid, bigint, int, text, boolean), public.group_sessions(uuid), public.session_page(uuid),
  public.session_in(uuid, text), public.session_out(uuid), public.session_arrive(uuid, boolean), public.session_leave(uuid),
  public.session_here(uuid, int), public.session_finish(uuid, text, text, boolean), public.cancel_session(uuid), public.set_group_kind(uuid, text) to authenticated;

-- ------------------------------------------------------------ reminders
-- Ten minutes before the start, to everyone who is in. They travel the same way
-- as the timer alerts, so the send-alerts function needs no change.
do $do$
begin
  if to_regclass('public.push_config') is null then
    raise notice 'Reminders are off: run notifications.sql, then run this file again.';
    return;
  end if;

  execute $f$
  create or replace function public.dm_reminders(p_until timestamptz)
  returns table (session_id uuid, user_id uuid, at bigint) language sql stable security definer set search_path = '' as $$
    select s.id, m.user_id, floor(extract(epoch from s.starts_at - interval '10 minutes') * 1000)::bigint
      from public.group_sessions s join public.session_members m on m.session_id = s.id
     where s.starts_at between now() and p_until + interval '10 minutes' and not m.reminded and m.arrived_at is null
       and s.starts_at - interval '10 minutes' > now() - interval '5 minutes'
  $$ $f$;

  execute $f$
  create or replace function public.due_alerts(p_until bigint)
  returns table (user_id uuid, at bigint, endpoint text, keys jsonb)
  language sql stable security definer set search_path = '' as $$
    select s.user_id, (a->>'at')::bigint, p.endpoint, p.keys
      from public.active_sessions s
      join public.push_subscriptions p on p.user_id = s.user_id
     cross join lateral jsonb_array_elements(s.blocks) a
     where s.next_at <= to_timestamp(p_until / 1000.0) and (a->>'at')::bigint <= p_until
    union
    select r.user_id, r.at, p.endpoint, p.keys
      from public.dm_reminders(to_timestamp(p_until / 1000.0)) r
      join public.push_subscriptions p on p.user_id = r.user_id
  $$ $f$;

  execute $f$
  create or replace function public.take_alert(p_user uuid, p_at bigint) returns jsonb
  language plpgsql security definer set search_path = '' as $$
  declare v_list jsonb; v_alert jsonb; v_rest jsonb; v_session uuid;
  begin
    select blocks into v_list from public.active_sessions where user_id = p_user for update;
    select a into v_alert from jsonb_array_elements(coalesce(v_list, '[]'::jsonb)) a where (a->>'at')::bigint = p_at limit 1;
    if v_alert is not null then
      select jsonb_agg(a order by (a->>'at')::bigint) into v_rest from jsonb_array_elements(v_list) a where (a->>'at')::bigint <> p_at;
      if v_rest is null then delete from public.active_sessions where user_id = p_user;
      else
        update public.active_sessions set blocks = v_rest, next_at = to_timestamp((v_rest->0->>'at')::bigint / 1000.0) where user_id = p_user;
      end if;
      return v_alert;
    end if;
    update public.session_members m set reminded = true
     where m.user_id = p_user and not m.reminded
       and m.session_id = (select r.session_id from public.dm_reminders(now() + interval '1 minute') r where r.user_id = p_user and r.at = p_at limit 1)
    returning m.session_id into v_session;
    if v_session is null then return null; end if;
    return (select jsonb_build_object('at', p_at, 'title', g.name || ' starts in 10 minutes',
              'body', case when m.focus = '' then 'Open Dayman to say what you will focus on.' else 'You said: ' || m.focus end)
              from public.group_sessions s join public.groups g on g.id = s.group_id
              join public.session_members m on m.session_id = s.id and m.user_id = p_user where s.id = v_session);
  end $$ $f$;

  revoke execute on function public.dm_reminders(timestamptz), public.due_alerts(bigint), public.take_alert(uuid, bigint) from public, anon, authenticated;
  grant execute on function public.due_alerts(bigint), public.take_alert(uuid, bigint) to service_role;

  perform cron.schedule('dayman-alerts', '* * * * *', $c$
    select public.dm_roll();
    select net.http_post(
      url := 'https://lhxnoljopinkshtwqdws.supabase.co/functions/v1/rapid-function',
      headers := jsonb_build_object('Content-Type', 'application/json',
                                    'x-cron-secret', (select cron_secret from public.push_config where id = 1)),
      body := '{}'::jsonb)
    where exists (select 1 from public.active_sessions where next_at <= now() + interval '65 seconds')
       or exists (select 1 from public.dm_reminders(now() + interval '65 seconds'))
       or exists (select 1 from public.push_config where public_key is null)
  $c$);
end $do$;
