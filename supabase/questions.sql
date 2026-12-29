-- Dayman: questions and replies under what each person shared after a session.
-- Run this once in the Supabase SQL Editor, AFTER groups.sql, notifications.sql
-- and sessions.sql. If any of those is ever run again, run this file again after
-- it. Running it again is safe and keeps every message.

create table if not exists public.session_replies (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.group_sessions(id) on delete cascade,
  about uuid not null references auth.users(id) on delete cascade, -- whose lesson
  user_id uuid not null references auth.users(id) on delete cascade, -- who wrote
  body text not null check (char_length(body) between 1 and 280),
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists idx_session_replies on public.session_replies (session_id, about, id);
create index if not exists idx_session_replies_user on public.session_replies (user_id, created_at);
-- Alerts waiting to be sent. Each is removed when it is sent.
create table if not exists public.reply_alerts (
  user_id uuid not null references auth.users(id) on delete cascade,
  at bigint not null,
  title text not null,
  body text not null,
  primary key (user_id, at)
);
alter table public.session_replies enable row level security;
alter table public.reply_alerts enable row level security;
revoke all on public.session_replies, public.reply_alerts from anon, authenticated;

-- One lesson with everything written under it. Checks that the caller belongs.
create or replace function public.session_talk(p_session uuid, p_about uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session); v_out jsonb;
begin
  select jsonb_build_object('session', v.id, 'group', v.group_id, 'about', m.user_id, 'me', m.user_id = auth.uid(),
      'kind', g.kind, 'name', coalesce(nullif(trim(p.display_name), ''), 'Member'), 'focus', m.focus, 'learned', m.learned,
      'replies', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'me', r.user_id = auth.uid(), 'body', r.body,
          'name', coalesce(nullif(trim(q.display_name), ''), 'Member'),
          'at', floor(extract(epoch from r.created_at) * 1000)::bigint,
          'can_delete', r.user_id = auth.uid() or g.owner_id = auth.uid()) order by r.id)
        from public.session_replies r left join public.profiles q on q.id = r.user_id
       where r.session_id = v.id and r.about = m.user_id), '[]'::jsonb))
    into v_out
    from public.session_members m join public.groups g on g.id = v.group_id left join public.profiles p on p.id = m.user_id
   where m.session_id = v.id and m.user_id = p_about and m.learned <> '';
  if v_out is null then raise exception 'no_lesson'; end if;
  return v_out;
end $$;

-- Writes under a lesson, and alerts its owner and everyone else in the talk.
create or replace function public.session_reply(p_session uuid, p_about uuid, p_body text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.group_sessions := public.dm_session(p_session); v_me uuid := public.dm_me(); v_name text; v_group text;
  v_body text := left(trim(regexp_replace(coalesce(p_body, ''), '\s+', ' ', 'g')), 280);
begin
  if v_body = '' then raise exception 'no_text'; end if;
  perform 1 from public.session_members where session_id = p_session and user_id = p_about and learned <> '';
  if not found then raise exception 'no_lesson'; end if;
  perform pg_advisory_xact_lock(hashtext(v_me::text));
  if (select count(*) from public.session_replies where user_id = v_me and created_at > now() - interval '10 minutes') >= 30 then
    raise exception 'slow_down';
  end if;
  insert into public.session_replies (session_id, about, user_id, body) values (p_session, p_about, v_me, v_body);

  delete from public.reply_alerts where at < floor(extract(epoch from now() - interval '10 minutes') * 1000)::bigint;
  select coalesce(nullif(trim(display_name), ''), 'Someone') into v_name from public.profiles where id = v_me;
  select name into v_group from public.groups where id = v.group_id;
  insert into public.reply_alerts (user_id, at, title, body)
  select t.user_id, floor(extract(epoch from clock_timestamp()) * 1000)::bigint,
         coalesce(v_name, 'Someone') || case when t.user_id = p_about and v_body like '%?%' then ' asked you a question' else ' replied in ' || v_group end,
         left(v_body, 200)
    from (select p_about as user_id union select user_id from public.session_replies where session_id = p_session and about = p_about) t
    join public.group_members g on g.group_id = v.group_id and g.user_id = t.user_id
   where t.user_id <> v_me
  on conflict do nothing;
  return public.session_talk(p_session, p_about);
end $$;

-- People delete their own messages. The person who runs the group can delete any.
create or replace function public.session_unreply(p_id bigint) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.session_replies; v public.group_sessions;
begin
  select * into r from public.session_replies where id = p_id;
  if r.id is null then raise exception 'no_lesson'; end if;
  v := public.dm_session(r.session_id);
  if r.user_id <> public.dm_me() then perform public.dm_owner(v.group_id); end if;
  delete from public.session_replies where id = p_id;
  return public.session_talk(r.session_id, r.about);
end $$;

-- What the group shared in the last two weeks, newest first.
create or replace function public.group_lessons(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.dm_member(p_group);
  return coalesce((select jsonb_agg(to_jsonb(x) order by x.start desc, x.name) from (
    select s.id as session, m.user_id as about, m.user_id = auth.uid() as me, coalesce(nullif(trim(p.display_name), ''), 'Member') as name,
           m.learned, floor(extract(epoch from s.starts_at) * 1000)::bigint as start,
           (select count(*) from public.session_replies r where r.session_id = s.id and r.about = m.user_id) as replies,
           -- the newest message from someone else, and whether this person is in the talk
           (select floor(extract(epoch from max(r.created_at)) * 1000)::bigint from public.session_replies r
             where r.session_id = s.id and r.about = m.user_id and r.user_id <> auth.uid()) as latest,
           m.user_id = auth.uid() or exists (select 1 from public.session_replies r
             where r.session_id = s.id and r.about = m.user_id and r.user_id = auth.uid()) as mine
      from public.group_sessions s join public.session_members m on m.session_id = s.id
      left join public.profiles p on p.id = m.user_id
     where s.group_id = p_group and m.learned <> '' and s.starts_at > now() - interval '14 days'
     order by s.starts_at desc limit 40) x), '[]'::jsonb);
end $$;

revoke execute on function public.session_talk(uuid, uuid), public.session_reply(uuid, uuid, text),
  public.session_unreply(bigint), public.group_lessons(uuid) from public, anon, authenticated;
grant execute on function public.session_talk(uuid, uuid), public.session_reply(uuid, uuid, text),
  public.session_unreply(bigint), public.group_lessons(uuid) to authenticated;

-- ------------------------------------------------------------ alerts
-- Replies travel the same way as the timer alerts and session reminders, so the
-- edge function needs no change.
do $do$
begin
  if to_regclass('public.push_config') is null then
    raise notice 'Reply alerts are off: run notifications.sql and sessions.sql, then run this file again.';
    return;
  end if;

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
    union
    select r.user_id, r.at, p.endpoint, p.keys
      from public.reply_alerts r
      join public.push_subscriptions p on p.user_id = r.user_id
     where r.at <= p_until and r.at > floor(extract(epoch from now() - interval '5 minutes') * 1000)::bigint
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
    delete from public.reply_alerts r where r.user_id = p_user and r.at = p_at
    returning jsonb_build_object('at', r.at, 'title', r.title, 'body', r.body) into v_alert;
    if v_alert is not null then return v_alert; end if;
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

  revoke execute on function public.due_alerts(bigint), public.take_alert(uuid, bigint) from public, anon, authenticated;
  grant execute on function public.due_alerts(bigint), public.take_alert(uuid, bigint) to service_role;

  -- "rapid-function" is the address Supabase gave to the function named send-alerts.
  perform cron.schedule('dayman-alerts', '* * * * *', $c$
    select public.dm_roll();
    select net.http_post(
      url := 'https://lhxnoljopinkshtwqdws.supabase.co/functions/v1/rapid-function',
      headers := jsonb_build_object('Content-Type', 'application/json',
                                    'x-cron-secret', (select cron_secret from public.push_config where id = 1)),
      body := '{}'::jsonb)
    where exists (select 1 from public.active_sessions where next_at <= now() + interval '65 seconds')
       or exists (select 1 from public.dm_reminders(now() + interval '65 seconds'))
       or exists (select 1 from public.reply_alerts r join public.push_subscriptions p on p.user_id = r.user_id
                   where r.at > floor(extract(epoch from now() - interval '5 minutes') * 1000)::bigint)
       or exists (select 1 from public.push_config where public_key is null)
  $c$);
end $do$;
