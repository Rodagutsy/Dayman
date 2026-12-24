-- Dayman: fixes "Database error saving new user".
-- Run once in the Supabase SQL Editor. Safe to run again.
--
-- Supabase creates logins as a user that only looks in the "auth" schema, so
-- the old function could not find the "profiles" table and every sign-up was
-- refused. The table is now named in full.

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  created_at timestamptz default now()
);
alter table public.profiles add column if not exists display_name text;
alter table public.profiles enable row level security;

create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data->>'display_name', ''))
  on conflict (id) do nothing;
  return new;
exception when others then
  -- a missing profile must never stop someone from signing up
  raise warning 'handle_new_user: %', sqlerrm;
  return new;
end;
$$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Anyone whose login exists without a profile gets one now.
insert into public.profiles (id, display_name)
select u.id, coalesce(u.raw_user_meta_data->>'display_name', '') from auth.users u
on conflict (id) do nothing;

-- The result should show one line: on_auth_user_created.
-- Any other line is an extra trigger that can also refuse sign-ups.
select tgname as trigger_on_signup, tgfoid::regprocedure as runs
from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal;
