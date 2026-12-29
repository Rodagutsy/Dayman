-- Dayman: practice questions in a group. Someone drops a question (a photo or
-- text), everyone answers before the time ends, and the answers and marks show
-- together. Run this once in the Supabase SQL Editor, AFTER questions.sql.
-- Running it again is safe and keeps everything.

create table if not exists public.group_rounds (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade, -- who asked, and marks
  body text not null default '',
  answer text not null default '',
  has_photo boolean not null default false,
  minutes int not null check (minutes in (1, 5, 10, 20)),
  created_at timestamptz not null default clock_timestamp(),
  ends_at timestamptz not null
);
create index if not exists idx_group_rounds on public.group_rounds (group_id, created_at desc);
-- Kept apart, so lists stay light. Deleted after 30 days.
create table if not exists public.round_photos (
  round_id uuid primary key references public.group_rounds(id) on delete cascade,
  data text not null check (char_length(data) <= 420000 and data ~ '^data:image/(jpeg|webp|png);base64,[A-Za-z0-9+/=]+$'),
  created_at timestamptz not null default now()
);
create table if not exists public.round_answers (
  round_id uuid not null references public.group_rounds(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 200),
  correct boolean, -- empty until it is marked
  created_at timestamptz not null default clock_timestamp(),
  primary key (round_id, user_id)
);
create index if not exists idx_round_answers_user on public.round_answers (user_id);
create table if not exists public.round_replies (
  id bigint generated always as identity primary key,
  round_id uuid not null references public.group_rounds(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 280),
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists idx_round_replies on public.round_replies (round_id, id);
create index if not exists idx_round_replies_user on public.round_replies (user_id, created_at);
-- Answers given after the time, for practice. They never count in the ranking.
create table if not exists public.round_tries (
  round_id uuid not null references public.group_rounds(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 200),
  correct boolean,
  created_at timestamptz not null default clock_timestamp(),
  primary key (round_id, user_id)
);
alter table public.round_tries enable row level security;
revoke all on public.round_tries from anon, authenticated;
alter table public.group_rounds enable row level security;
alter table public.round_photos enable row level security;
alter table public.round_answers enable row level security;
alter table public.round_replies enable row level security;
revoke all on public.group_rounds, public.round_photos, public.round_answers, public.round_replies from anon, authenticated;

-- ------------------------------------------------------------ helpers (private)
create or replace function public.dm_round(p_round uuid) returns public.group_rounds
language plpgsql stable security definer set search_path = '' as $$
declare v public.group_rounds;
begin
  select * into v from public.group_rounds where id = p_round;
  if v.id is null then raise exception 'no_round'; end if;
  perform public.dm_member(v.group_id);
  return v;
end $$;

-- "b.", " B " and "(B)" are the same answer. Anything less clear is left to the
-- person who asked.
create or replace function public.dm_plain(p text) returns text
language sql immutable set search_path = '' as $$
  select regexp_replace(regexp_replace(lower(coalesce(p, '')), '^\s*(option|answer( is)?)[\s:]+', ''), '(^[\s(,;:]+|[\s().,;:]+$|\s+)', '', 'g')
$$;

create or replace function public.dm_name(p_user uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select nullif(trim(display_name), '') from public.profiles where id = p_user), 'Member')
$$;
create or replace function public.dm_ms(p timestamptz) returns bigint
language sql immutable set search_path = '' as $$ select floor(extract(epoch from p) * 1000)::bigint $$;

-- Right answers in a group since a moment: the top three, and the caller.
create or replace function public.dm_rank(p_group uuid, p_since timestamptz) returns jsonb
language sql stable security definer set search_path = '' as $$
  with t as (
    select a.user_id, count(*) filter (where a.correct) as ok, count(*) as n
      from public.group_rounds r join public.round_answers a on a.round_id = r.id
      join public.group_members g on g.group_id = r.group_id and g.user_id = a.user_id
     where r.group_id = p_group and r.created_at >= p_since and r.ends_at <= clock_timestamp() and a.correct is not null
     group by a.user_id
  ), p as (select *, rank() over (order by ok desc) as place from t where ok > 0),
  o as (select *, row_number() over (order by place, n, user_id) as i from p)
  select coalesce(jsonb_agg(jsonb_build_object('place', place, 'name', public.dm_name(user_id), 'me', user_id = auth.uid(), 'ok', ok, 'n', n) order by i), '[]'::jsonb)
    from o where i <= 3 or user_id = auth.uid()
$$;

-- What everyone may see. Answers and the right answer stay hidden until the time
-- is over, except for the person who asked, who can mark as they come in.
create or replace function public.dm_round_json(v public.group_rounds) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare v_me uuid := auth.uid(); v_done boolean; v_open boolean; v_owner boolean;
begin
  select * into v from public.group_rounds where id = v.id;
  v_done := v.ends_at <= clock_timestamp();
  v_open := v_done or v.user_id = v_me;
  v_owner := exists (select 1 from public.groups where id = v.group_id and owner_id = v_me);
  return jsonb_build_object('id', v.id, 'group', v.group_id, 'by', public.dm_name(v.user_id), 'mine', v.user_id = v_me,
    'body', v.body, 'photo', exists (select 1 from public.round_photos where round_id = v.id), 'had_photo', v.has_photo,
    'now', public.dm_ms(clock_timestamp()), 'start', public.dm_ms(v.created_at), 'ends', public.dm_ms(v.ends_at), 'done', v_done,
    'answer', case when v_open then v.answer end, 'can_delete', v.user_id = v_me or v_owner,
    'people', (select count(*) from public.group_members where group_id = v.group_id and user_id <> v.user_id),
    'answered', (select count(*) from public.round_answers where round_id = v.id),
    'sent', (select body from public.round_answers where round_id = v.id and user_id = v_me),
    'tried', (select jsonb_build_object('body', body, 'correct', correct) from public.round_tries where round_id = v.id and user_id = v_me),
    'answers', case when v_open then coalesce((select jsonb_agg(jsonb_build_object('id', a.user_id, 'me', a.user_id = v_me,
        'name', public.dm_name(a.user_id), 'body', a.body, 'correct', a.correct) order by a.created_at)
      from public.round_answers a where a.round_id = v.id), '[]'::jsonb) end,
    'replies', case when v_done then coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'me', r.user_id = v_me, 'body', r.body,
        'name', public.dm_name(r.user_id), 'at', public.dm_ms(r.created_at), 'can_delete', r.user_id = v_me or v_owner) order by r.id)
      from public.round_replies r where r.round_id = v.id), '[]'::jsonb) else '[]'::jsonb end);
end $$;

-- ------------------------------------------------------------ what the app calls
-- Forty at a time, newest first, from the last 30 days.
create or replace function public.dm_round_list(p_group uuid, p_before timestamptz) returns jsonb
language sql volatile security definer set search_path = '' as $$
  with x as (
    select r.id, public.dm_name(r.user_id) as by, r.user_id = auth.uid() as mine, left(r.body, 90) as body, r.has_photo as photo,
           public.dm_ms(r.created_at) as start, public.dm_ms(r.ends_at) as ends, r.ends_at <= clock_timestamp() as done,
           a.user_id is not null as sent, case when r.ends_at <= clock_timestamp() then a.correct end as correct,
           exists (select 1 from public.round_tries t where t.round_id = r.id and t.user_id = auth.uid()) as tried,
           (select count(*) from public.round_answers z where z.round_id = r.id) as answered,
           case when r.ends_at <= clock_timestamp() then (select count(*) from public.round_answers z where z.round_id = r.id and z.correct) end as right,
           case when r.user_id = auth.uid() then (select count(*) from public.round_answers z where z.round_id = r.id and z.correct is null) else 0 end as to_mark,
           row_number() over (order by r.created_at desc, r.id) as i
      from public.group_rounds r left join public.round_answers a on a.round_id = r.id and a.user_id = auth.uid()
     where r.group_id = p_group and r.created_at > now() - interval '30 days' and (p_before is null or r.created_at < p_before)
     order by r.created_at desc, r.id limit 41)
  select jsonb_build_object('rounds', coalesce((select jsonb_agg(to_jsonb(x) - 'i' order by i) from x where i <= 40), '[]'::jsonb),
                            'more', exists (select 1 from x where i = 41))
$$;

create or replace function public.group_rounds(p_group uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform public.dm_member(p_group);
  return jsonb_build_object('now', public.dm_ms(clock_timestamp()),
    'week', public.dm_rank(p_group, public.dm_week()::timestamp at time zone 'Africa/Lagos'),
    'month', public.dm_rank(p_group, date_trunc('month', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos'))
    || public.dm_round_list(p_group, null);
end $$;

-- The questions before one that is already on the screen.
create or replace function public.rounds_older(p_group uuid, p_round uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform public.dm_member(p_group);
  return public.dm_round_list(p_group, (select created_at from public.group_rounds where id = p_round and group_id = p_group));
end $$;

create or replace function public.round_page(p_round uuid) returns jsonb
language sql volatile security definer set search_path = '' as $$ select public.dm_round_json(public.dm_round(p_round)) $$;

create or replace function public.round_photo(p_round uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.dm_round(p_round);
  return (select data from public.round_photos where round_id = p_round);
end $$;

create or replace function public.round_new(p_group uuid, p_body text, p_photo text, p_answer text, p_minutes int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds; v_me uuid := public.dm_me(); v_name text;
  v_body text := left(trim(coalesce(p_body, '')), 600);
begin
  perform public.dm_member(p_group);
  if v_body = '' and coalesce(p_photo, '') = '' then raise exception 'no_question'; end if;
  perform pg_advisory_xact_lock(hashtext(p_group::text));
  delete from public.round_photos where created_at < now() - interval '30 days';
  if (select count(*) from public.group_rounds where group_id = p_group and created_at > now() - interval '1 day') >= 60 then raise exception 'enough_today'; end if;
  insert into public.group_rounds (group_id, user_id, body, answer, has_photo, minutes, ends_at)
  values (p_group, v_me, v_body, left(trim(regexp_replace(coalesce(p_answer, ''), '\s+', ' ', 'g')), 200), coalesce(p_photo, '') <> '',
          p_minutes, clock_timestamp() + make_interval(mins => p_minutes)) returning * into v;
  if v.has_photo then insert into public.round_photos (round_id, data) values (v.id, p_photo); end if;
  v_name := public.dm_name(v_me);
  insert into public.reply_alerts (user_id, at, title, body)
  select m.user_id, public.dm_ms(clock_timestamp()), v_name || ' dropped a question',
         'You have ' || p_minutes || case when p_minutes = 1 then ' minute' else ' minutes' end || ' to answer.'
    from public.group_members m where m.group_id = p_group and m.user_id <> v_me
  union all select v_me, public.dm_ms(v.ends_at), 'Time is up', 'See the answers to your question.'
  on conflict do nothing;
  return public.dm_round_json(v);
end $$;

-- Ends a round now, and moves the "time is up" alerts with it.
create or replace function public.dm_close(p_round uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_old bigint; v_by uuid; v_new timestamptz := clock_timestamp();
begin
  select public.dm_ms(ends_at), user_id into v_old, v_by from public.group_rounds where id = p_round and ends_at > v_new for update;
  if v_old is null then return; end if;
  update public.group_rounds set ends_at = v_new where id = p_round;
  delete from public.reply_alerts where at = v_old and (user_id = v_by or user_id in (select user_id from public.round_answers where round_id = p_round));
  insert into public.reply_alerts (user_id, at, title, body)
  select a.user_id, public.dm_ms(v_new), 'Time is up', 'See who got it right.' from public.round_answers a
   where a.round_id = p_round and a.user_id is distinct from auth.uid()
  union all select v_by, public.dm_ms(v_new), 'Time is up', 'See the answers to your question.' where v_by is distinct from auth.uid()
  on conflict do nothing;
end $$;

create or replace function public.round_answer(p_round uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round); v_me uuid := public.dm_me();
  v_body text := left(trim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g')), 200);
begin
  if v_body = '' then raise exception 'no_text'; end if;
  if v.user_id = v_me then raise exception 'your_question'; end if;
  select * into v from public.group_rounds where id = p_round for update;
  if v.ends_at + interval '3 seconds' < clock_timestamp() then raise exception 'time_up'; end if;
  insert into public.round_answers (round_id, user_id, body, correct)
  values (p_round, v_me, v_body, case when v.answer <> '' and public.dm_plain(v.answer) = public.dm_plain(v_body) then true end)
  on conflict do nothing; -- one answer each
  if v.ends_at > clock_timestamp() then
    insert into public.reply_alerts (user_id, at, title, body) values (v_me, public.dm_ms(v.ends_at), 'Time is up', 'See who got it right.') on conflict do nothing;
    if not exists (select 1 from public.group_members m where m.group_id = v.group_id and m.user_id <> v.user_id
                    and not exists (select 1 from public.round_answers a where a.round_id = p_round and a.user_id = m.user_id)) then
      perform public.dm_close(p_round); -- everyone has answered
    end if;
  end if;
  return public.dm_round_json(v);
end $$;

-- For someone who missed it. No points, and only once the time is over.
create or replace function public.round_try(p_round uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round); v_me uuid := public.dm_me();
  v_body text := left(trim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g')), 200);
begin
  if v_body = '' then raise exception 'no_text'; end if;
  if v.user_id = v_me then raise exception 'your_question'; end if;
  if v.ends_at > clock_timestamp() then raise exception 'not_over'; end if;
  if not exists (select 1 from public.round_answers where round_id = p_round and user_id = v_me) then
    insert into public.round_tries (round_id, user_id, body, correct)
    values (p_round, v_me, v_body, case when v.answer <> '' and public.dm_plain(v.answer) = public.dm_plain(v_body) then true end)
    on conflict do nothing;
  end if;
  return public.dm_round_json(v);
end $$;

create or replace function public.round_mark(p_round uuid, p_user uuid, p_ok boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round);
begin
  if v.user_id <> public.dm_me() then raise exception 'not_yours'; end if;
  update public.round_answers set correct = p_ok where round_id = p_round and user_id = p_user;
  return public.dm_round_json(v);
end $$;

create or replace function public.round_end(p_round uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round);
begin
  if v.user_id <> public.dm_me() then raise exception 'not_yours'; end if;
  perform public.dm_close(p_round);
  return public.dm_round_json(v);
end $$;

create or replace function public.round_reply(p_round uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round); v_me uuid := public.dm_me(); v_name text; v_group text;
  v_body text := left(trim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g')), 280);
begin
  if v_body = '' then raise exception 'no_text'; end if;
  if v.ends_at > clock_timestamp() then raise exception 'not_over'; end if;
  perform pg_advisory_xact_lock(hashtext(v_me::text));
  if (select count(*) from public.round_replies where user_id = v_me and created_at > now() - interval '10 minutes') >= 30 then raise exception 'slow_down'; end if;
  insert into public.round_replies (round_id, user_id, body) values (p_round, v_me, v_body);
  v_name := public.dm_name(v_me);
  select name into v_group from public.groups where id = v.group_id;
  insert into public.reply_alerts (user_id, at, title, body)
  select t.user_id, public.dm_ms(clock_timestamp()),
         v_name || case when t.user_id = v.user_id and v_body like '%?%' then ' asked you a question' else ' replied in ' || v_group end, left(v_body, 200)
    from (select v.user_id as user_id union select user_id from public.round_replies where round_id = p_round) t
    join public.group_members g on g.group_id = v.group_id and g.user_id = t.user_id
   where t.user_id <> v_me on conflict do nothing;
  return public.dm_round_json(v);
end $$;

create or replace function public.round_unreply(p_id bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.round_replies; v public.group_rounds;
begin
  select * into r from public.round_replies where id = p_id;
  if r.id is null then raise exception 'no_round'; end if;
  v := public.dm_round(r.round_id);
  if r.user_id <> public.dm_me() then perform public.dm_owner(v.group_id); end if;
  delete from public.round_replies where id = p_id;
  return public.dm_round_json(v);
end $$;

create or replace function public.round_delete(p_round uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v public.group_rounds := public.dm_round(p_round);
begin
  if v.user_id <> public.dm_me() then perform public.dm_owner(v.group_id); end if;
  delete from public.reply_alerts where at = public.dm_ms(v.ends_at) and (user_id = v.user_id or user_id in (select user_id from public.round_answers where round_id = p_round));
  delete from public.group_rounds where id = p_round;
end $$;

-- ------------------------------------------------------------ who may call what
revoke execute on function public.dm_round(uuid), public.dm_plain(text), public.dm_name(uuid), public.dm_ms(timestamptz), public.dm_rank(uuid, timestamptz),
  public.dm_round_json(public.group_rounds), public.dm_close(uuid), public.group_rounds(uuid), public.round_page(uuid), public.round_photo(uuid),
  public.round_new(uuid, text, text, text, int), public.round_answer(uuid, text), public.round_mark(uuid, uuid, boolean), public.round_end(uuid),
  public.round_reply(uuid, text), public.round_unreply(bigint), public.round_delete(uuid),
  public.dm_round_list(uuid, timestamptz), public.rounds_older(uuid, uuid), public.round_try(uuid, text) from public, anon, authenticated;
grant execute on function public.group_rounds(uuid), public.round_page(uuid), public.round_photo(uuid),
  public.round_new(uuid, text, text, text, int), public.round_answer(uuid, text), public.round_mark(uuid, uuid, boolean), public.round_end(uuid),
  public.round_reply(uuid, text), public.round_unreply(bigint), public.round_delete(uuid),
  public.rounds_older(uuid, uuid), public.round_try(uuid, text) to authenticated;

-- ------------------------------------------------------------ alerts without the wait
-- The every-minute job is too slow for a one-minute question, so new messages
-- call the function at once. The job stays, and catches anything missed.
create or replace function public.dm_ring() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from fresh f join public.push_subscriptions p on p.user_id = f.user_id where f.at <= public.dm_ms(clock_timestamp()) + 5000) then
    perform net.http_post(
      url := 'https://lhxnoljopinkshtwqdws.supabase.co/functions/v1/rapid-function',
      headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', (select cron_secret from public.push_config where id = 1)),
      body := '{}'::jsonb);
  end if;
  return null;
exception when others then return null; -- an alert must never stop a message
end $$;
revoke execute on function public.dm_ring() from public, anon, authenticated;
create or replace trigger dm_ring_now after insert on public.reply_alerts
  referencing new table as fresh for each statement execute function public.dm_ring();
