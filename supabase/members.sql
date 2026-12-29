-- Dayman: who can join a group. The person who runs it can approve new members,
-- and anyone they remove stays out until they are let back in. Run this once in
-- the Supabase SQL Editor, AFTER rounds.sql. If groups.sql is ever run again,
-- run this file again after it. Running it again is safe and keeps everything.

alter table public.groups add column if not exists approve boolean not null default false;
create table if not exists public.group_removed (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  removed_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create table if not exists public.group_requests (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  asked_at timestamptz not null default now(),
  declined_at timestamptz,
  primary key (group_id, user_id)
);
alter table public.group_removed enable row level security;
alter table public.group_requests enable row level security;
revoke all on public.group_removed, public.group_requests from anon, authenticated;

create or replace function public.join_group(p_code text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_me uuid := public.dm_me(); v public.groups; r public.group_requests;
begin
  perform pg_advisory_xact_lock(hashtext(v_me::text));
  select * into v from public.groups where code = upper(p_code) for update;
  if v.id is null then raise exception 'expired'; end if;
  if exists (select 1 from public.group_members where group_id = v.id and user_id = v_me) then
    return jsonb_build_object('id', v.id, 'name', v.name);
  end if;
  if (select count(*) from public.group_members where group_id = v.id) >= 50 then raise exception 'full'; end if;
  if (select count(*) from public.group_members where user_id = v_me) >= 5 then raise exception 'too_many_groups'; end if;
  if v.approve or exists (select 1 from public.group_removed where group_id = v.id and user_id = v_me) then
    select * into r from public.group_requests where group_id = v.id and user_id = v_me;
    if r.declined_at > now() - interval '7 days' then raise exception 'declined'; end if;
    if r.user_id is null or r.declined_at is not null then
      if (select count(*) from public.group_requests where group_id = v.id and declined_at is null) >= 50 then raise exception 'full'; end if;
      insert into public.group_requests (group_id, user_id) values (v.id, v_me)
      on conflict (group_id, user_id) do update set asked_at = now(), declined_at = null;
      insert into public.reply_alerts (user_id, at, title, body)
      select v.owner_id, public.dm_ms(clock_timestamp()), public.dm_name(v_me) || ' wants to join', 'Open ' || v.name || ' to let them in.'
       where v.owner_id is not null on conflict do nothing;
    end if;
    return jsonb_build_object('id', v.id, 'name', v.name, 'pending', true);
  end if;
  insert into public.group_members (group_id, user_id) values (v.id, v_me);
  delete from public.group_requests where group_id = v.id and user_id = v_me;
  return jsonb_build_object('id', v.id, 'name', v.name);
end $$;

create or replace function public.remove_member(p_group uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_owner(p_group);
  if p_user = public.dm_me() then raise exception 'use_leave'; end if;
  delete from public.group_members where group_id = p_group and user_id = p_user;
  if found then insert into public.group_removed (group_id, user_id) values (p_group, p_user) on conflict do nothing; end if;
end $$;

-- For the person who runs the group: the switch, and who is waiting.
create or replace function public.group_gate(p_group uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.dm_owner(p_group);
  return jsonb_build_object('approve', (select approve from public.groups where id = p_group),
    'waiting', coalesce((select jsonb_agg(jsonb_build_object('id', r.user_id, 'name', public.dm_name(r.user_id),
        'removed', exists (select 1 from public.group_removed x where x.group_id = p_group and x.user_id = r.user_id)) order by r.asked_at)
      from public.group_requests r where r.group_id = p_group and r.declined_at is null), '[]'::jsonb));
end $$;

create or replace function public.set_group_gate(p_group uuid, p_on boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.dm_owner(p_group);
  update public.groups set approve = coalesce(p_on, false) where id = p_group;
end $$;

create or replace function public.answer_request(p_group uuid, p_user uuid, p_ok boolean) returns void
language plpgsql security definer set search_path = '' as $$
declare v_name text;
begin
  perform public.dm_owner(p_group);
  perform pg_advisory_xact_lock(hashtext(p_user::text));
  perform 1 from public.group_requests where group_id = p_group and user_id = p_user and declined_at is null for update;
  if not found then return; end if;
  if not coalesce(p_ok, false) then
    update public.group_requests set declined_at = now() where group_id = p_group and user_id = p_user;
    return;
  end if;
  select name into v_name from public.groups where id = p_group for update;
  if (select count(*) from public.group_members where group_id = p_group) >= 50 then raise exception 'full'; end if;
  if (select count(*) from public.group_members where user_id = p_user) >= 5 then raise exception 'they_max'; end if;
  insert into public.group_members (group_id, user_id) values (p_group, p_user) on conflict do nothing;
  delete from public.group_requests where group_id = p_group and user_id = p_user;
  delete from public.group_removed where group_id = p_group and user_id = p_user;
  insert into public.reply_alerts (user_id, at, title, body)
  values (p_user, public.dm_ms(clock_timestamp()), 'You are in ' || v_name, 'Open Dayman to meet your group.') on conflict do nothing;
end $$;

revoke execute on function public.join_group(text), public.remove_member(uuid, uuid), public.group_gate(uuid),
  public.set_group_gate(uuid, boolean), public.answer_request(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function public.join_group(text), public.remove_member(uuid, uuid), public.group_gate(uuid),
  public.set_group_gate(uuid, boolean), public.answer_request(uuid, uuid, boolean) to authenticated;
