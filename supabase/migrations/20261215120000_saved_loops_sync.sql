-- Saved loops: cloud sync (phase 2)
-- Run once in the Supabase dashboard: SQL Editor → New query → paste this file → Run.
-- Safe to run again: every statement checks before it creates.
--
-- loops            one row per saved loop. id is the loop's id on the device. data is the loop record
--                  (tracks, tempo, bars…) without its audio. deleted_at marks a deleted loop, so the
--                  delete reaches the user's other devices.
-- loop-audio       private Storage bucket. Each audio track is one file at <user_id>/<loop_id>/<aid>,
--                  16-bit little-endian mono PCM.
-- Each user can read and write only their own rows and their own folder.

create table if not exists public.loops (
  id          uuid primary key,
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name        text not null default '',
  data        jsonb,                                   -- null once deleted
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),      -- set by the device that made the change
  deleted_at  timestamptz,                             -- tombstone
  synced_at   timestamptz not null default clock_timestamp()  -- set by the server on every write; devices pull "since"
);

create index if not exists loops_user_synced_idx on public.loops (user_id, synced_at);

-- Last writer wins: an update older than what's stored is dropped. The owner and created_at never change.
create or replace function public.loops_before_write()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' then
    if new.updated_at < old.updated_at then
      return null;  -- keep the newer row
    end if;
    new.user_id := old.user_id;
    new.created_at := old.created_at;
  end if;
  new.synced_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists loops_before_write on public.loops;
create trigger loops_before_write
  before insert or update on public.loops
  for each row execute function public.loops_before_write();

alter table public.loops enable row level security;

revoke all on public.loops from anon;
grant select, insert, update, delete on public.loops to authenticated;

drop policy if exists "loops: read own" on public.loops;
create policy "loops: read own" on public.loops
  for select to authenticated using ((select auth.uid()) = user_id);

drop policy if exists "loops: add own" on public.loops;
create policy "loops: add own" on public.loops
  for insert to authenticated with check ((select auth.uid()) = user_id);

drop policy if exists "loops: change own" on public.loops;
create policy "loops: change own" on public.loops
  for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "loops: remove own" on public.loops;
create policy "loops: remove own" on public.loops
  for delete to authenticated using ((select auth.uid()) = user_id);

-- Audio: a private bucket, 50 MB a file at most (an 8-bar take is about 2 MB).
insert into storage.buckets (id, name, public, file_size_limit)
values ('loop-audio', 'loop-audio', false, 52428800)
on conflict (id) do nothing;

drop policy if exists "loop-audio: read own" on storage.objects;
create policy "loop-audio: read own" on storage.objects
  for select to authenticated
  using (bucket_id = 'loop-audio' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "loop-audio: add own" on storage.objects;
create policy "loop-audio: add own" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'loop-audio' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "loop-audio: change own" on storage.objects;
create policy "loop-audio: change own" on storage.objects
  for update to authenticated
  using (bucket_id = 'loop-audio' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'loop-audio' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "loop-audio: remove own" on storage.objects;
create policy "loop-audio: remove own" on storage.objects
  for delete to authenticated
  using (bucket_id = 'loop-audio' and (storage.foldername(name))[1] = (select auth.uid())::text);
