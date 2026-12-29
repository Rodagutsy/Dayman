-- Dayman: alerts that arrive while the app is closed or the phone is locked.
-- Run this once in the Supabase SQL Editor, AFTER deploying the send-alerts
-- Edge Function. Running it again is safe.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- One row per person: the alerts still to come in the running plan.
alter table public.active_sessions add column if not exists next_at timestamptz;
alter table public.active_sessions enable row level security;

-- Private settings. The function creates its own key pair on its first run.
-- No policies on purpose: only the server can read this table.
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  public_key text,
  private_key jsonb,
  cron_secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;
insert into public.push_config (id) values (1) on conflict (id) do nothing;

-- The app needs the public key to register for alerts.
create or replace function public.push_public_key() returns text
language sql stable security definer set search_path = ''
as $$ select public_key from public.push_config where id = 1 $$;

-- Saves the caller's own upcoming alerts. Times are sent as "milliseconds from
-- now", so a phone with a wrong clock still gets its alerts at the right moment.
create or replace function public.save_alerts(p_alerts jsonb) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_list jsonb;
begin
  if v_user is null then raise exception 'Not signed in'; end if;
  if jsonb_typeof(p_alerts) is distinct from 'array' or jsonb_array_length(p_alerts) > 100 then
    raise exception 'Invalid alerts';
  end if;
  select jsonb_agg(jsonb_build_object(
           'at', floor(extract(epoch from clock_timestamp()) * 1000)::bigint + (a->>'in')::bigint,
           'title', left(a->>'title', 120), 'body', left(a->>'body', 200))
         order by (a->>'in')::bigint)
    into v_list
    from jsonb_array_elements(p_alerts) a
   where (a->>'in')::bigint between 0 and 172800000; -- at most two days ahead
  if v_list is null then
    delete from public.active_sessions where user_id = v_user;
    return;
  end if;
  insert into public.active_sessions (user_id, blocks, scheduled_at, next_at)
  values (v_user, v_list, now(), to_timestamp((v_list->0->>'at')::bigint / 1000.0))
  on conflict (user_id) do update
    set blocks = excluded.blocks, scheduled_at = excluded.scheduled_at, next_at = excluded.next_at;
end;
$$;

-- Server only: alerts due before p_until, with the device to send them to.
create or replace function public.due_alerts(p_until bigint)
returns table (user_id uuid, at bigint, endpoint text, keys jsonb)
language sql stable security definer set search_path = ''
as $$
  select s.user_id, (a->>'at')::bigint, p.endpoint, p.keys
    from public.active_sessions s
    join public.push_subscriptions p on p.user_id = s.user_id
   cross join lateral jsonb_array_elements(s.blocks) a
   where s.next_at <= to_timestamp(p_until / 1000.0) and (a->>'at')::bigint <= p_until
$$;

-- Server only: removes one alert and returns it. Returns nothing when the plan
-- was paused, changed or ended in the meantime, or when it was already sent.
create or replace function public.take_alert(p_user uuid, p_at bigint) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_list jsonb; v_alert jsonb; v_rest jsonb;
begin
  select blocks into v_list from public.active_sessions where user_id = p_user for update;
  if v_list is null then return null; end if;
  select a into v_alert from jsonb_array_elements(v_list) a where (a->>'at')::bigint = p_at limit 1;
  if v_alert is null then return null; end if;
  select jsonb_agg(a order by (a->>'at')::bigint) into v_rest
    from jsonb_array_elements(v_list) a where (a->>'at')::bigint <> p_at;
  if v_rest is null then
    delete from public.active_sessions where user_id = p_user;
  else
    update public.active_sessions
       set blocks = v_rest, next_at = to_timestamp((v_rest->0->>'at')::bigint / 1000.0)
     where user_id = p_user;
  end if;
  return v_alert;
end;
$$;

revoke execute on function public.push_public_key(), public.save_alerts(jsonb),
  public.due_alerts(bigint), public.take_alert(uuid, bigint) from public, anon, authenticated;
grant execute on function public.push_public_key(), public.save_alerts(jsonb) to authenticated;
grant execute on function public.due_alerts(bigint), public.take_alert(uuid, bigint) to service_role;
grant select, update on public.push_config to service_role;

-- Every minute: call the function, but only when an alert is close (or on the
-- very first run, so that it can create its keys).
select cron.schedule('dayman-alerts', '* * * * *', $$
  select net.http_post(
    url := 'https://lhxnoljopinkshtwqdws.supabase.co/functions/v1/rapid-function',
    headers := jsonb_build_object('Content-Type', 'application/json',
                                  'x-cron-secret', (select cron_secret from public.push_config where id = 1)),
    body := '{}'::jsonb)
  where exists (select 1 from public.active_sessions where next_at <= now() + interval '65 seconds')
     or exists (select 1 from public.push_config where public_key is null)
$$);
