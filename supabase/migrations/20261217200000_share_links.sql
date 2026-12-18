-- Share links: a page where anyone with the link can hear one finished mix, and leave comments on it.
-- Run once in the Supabase dashboard: SQL Editor → New query → paste this file → Run.
-- Safe to run again: every statement checks before it creates.
--
-- shares           one row per link. id (random) is what's in the link.
-- share_comments   what listeners wrote, each at a moment in the song.
-- shared-songs     Storage bucket for the mixes, at <share id>/<version>.m4a. Files open by their exact address;
--                  there is no rule that lets visitors list them.
--
-- Visitors (not signed in) can't read or write either table. They only have two functions: shared_song() gives back
-- the one song whose id they already have, and add_share_comment() adds one comment to it.

create table if not exists public.shares (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid() references auth.users (id) on delete cascade,
  song_id      text not null check (char_length(song_id) between 1 and 80),
  title        text not null default '' check (char_length(title) <= 80),
  artist       text not null default '' check (char_length(artist) <= 60),
  path         text,                                   -- null until the mix is uploaded
  seconds      numeric not null default 0 check (seconds >= 0 and seconds <= 7200),
  peaks        jsonb not null default '[]'::jsonb check (jsonb_typeof(peaks) = 'array' and pg_column_size(peaks) < 8000),
  comments_on  boolean not null default true,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint shares_path_is_own check (path is null or path like id::text || '/%'),
  constraint shares_one_per_song unique (user_id, song_id)
);

create table if not exists public.share_comments (
  id          uuid primary key default gen_random_uuid(),
  share_id    uuid not null references public.shares (id) on delete cascade,
  at_seconds  numeric not null check (at_seconds >= 0 and at_seconds <= 7200),
  name        text not null check (char_length(name) between 1 and 40),
  body        text not null check (char_length(body) between 1 and 500),
  created_at  timestamptz not null default now()
);
create index if not exists share_comments_share_idx on public.share_comments (share_id, created_at);

-- The id and the owner of a link never change; 100 links a person at most.
create or replace function public.shares_before_write()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    new.id := old.id;
    new.user_id := old.user_id;
    new.created_at := old.created_at;
  elsif (select count(*) from public.shares s where s.user_id = new.user_id) >= 100 then
    raise exception 'You have 100 share links already. Turn one off first.';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
drop trigger if exists shares_before_write on public.shares;
create trigger shares_before_write before insert or update on public.shares
  for each row execute function public.shares_before_write();

alter table public.shares enable row level security;
alter table public.share_comments enable row level security;
revoke all on public.shares, public.share_comments from anon, authenticated;
grant select, insert, update, delete on public.shares to authenticated;
grant select, delete on public.share_comments to authenticated;  -- adding goes through add_share_comment()

drop policy if exists "shares: own" on public.shares;
create policy "shares: own" on public.shares for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

drop policy if exists "share_comments: read on own" on public.share_comments;
create policy "share_comments: read on own" on public.share_comments for select to authenticated
  using (exists (select 1 from public.shares s where s.id = share_id and s.user_id = (select auth.uid())));

drop policy if exists "share_comments: remove on own" on public.share_comments;
create policy "share_comments: remove on own" on public.share_comments for delete to authenticated
  using (exists (select 1 from public.shares s where s.id = share_id and s.user_id = (select auth.uid())));

-- What the listening page shows. Never the owner's id or email. null when there's no such link (or it's turned off).
create or replace function public.shared_song(p_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'title', s.title, 'artist', s.artist, 'path', s.path, 'seconds', s.seconds, 'peaks', s.peaks,
    'comments_on', s.comments_on, 'updated_at', s.updated_at,
    'comments', case when s.comments_on then coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'at', c.at_seconds, 'name', c.name, 'body', c.body, 'created_at', c.created_at)
                       order by c.at_seconds, c.created_at)
      from public.share_comments c where c.share_id = s.id), '[]'::jsonb) else '[]'::jsonb end)
  from public.shares s where s.id = p_id and s.path is not null;
$$;

create or replace function public.add_share_comment(p_id uuid, p_at numeric, p_name text, p_body text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_share public.shares%rowtype;
  v_name  text := left(btrim(coalesce(p_name, '')), 40);
  v_body  text := left(btrim(coalesce(p_body, '')), 500);
  v_new   public.share_comments%rowtype;
begin
  -- locked while we count, so a burst can't slip past the limits below
  select * into v_share from public.shares s where s.id = p_id and s.path is not null for update;
  if not found then raise exception 'This link has been turned off.'; end if;
  if not v_share.comments_on then raise exception 'Comments are off for this song.'; end if;
  if v_body = '' then raise exception 'Write something first.'; end if;
  if v_name = '' then v_name := 'Someone'; end if;
  if (select count(*) from public.share_comments c where c.share_id = p_id) >= 300 then
    raise exception 'This song has as many comments as it can hold.';
  end if;
  if (select count(*) from public.share_comments c where c.share_id = p_id and c.created_at > now() - interval '1 minute') >= 8 then
    raise exception 'Lots of comments right now. Try again in a minute.';
  end if;
  insert into public.share_comments (share_id, at_seconds, name, body)
  values (p_id, least(greatest(coalesce(p_at, 0), 0), greatest(v_share.seconds, 0)), v_name, v_body)
  returning * into v_new;
  return jsonb_build_object('id', v_new.id, 'at', v_new.at_seconds, 'name', v_new.name, 'body', v_new.body, 'created_at', v_new.created_at);
end;
$$;

revoke all on function public.shared_song(uuid) from public;
revoke all on function public.add_share_comment(uuid, numeric, text, text) from public;
grant execute on function public.shared_song(uuid) to anon, authenticated;
grant execute on function public.add_share_comment(uuid, numeric, text, text) to anon, authenticated;

-- The mixes: 40 MB each at most (about 25 minutes), and only this kind of audio file.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('shared-songs', 'shared-songs', true, 41943040, array['audio/mp4'])
on conflict (id) do nothing;

-- Signed in, you can manage the files of your own links, and nobody else's.
drop policy if exists "shared-songs: read own" on storage.objects;
create policy "shared-songs: read own" on storage.objects for select to authenticated
  using (bucket_id = 'shared-songs' and exists (select 1 from public.shares s
    where s.id::text = (storage.foldername(objects.name))[1] and s.user_id = (select auth.uid())));

drop policy if exists "shared-songs: add own" on storage.objects;
create policy "shared-songs: add own" on storage.objects for insert to authenticated
  with check (bucket_id = 'shared-songs' and exists (select 1 from public.shares s
    where s.id::text = (storage.foldername(objects.name))[1] and s.user_id = (select auth.uid())));

drop policy if exists "shared-songs: remove own" on storage.objects;
create policy "shared-songs: remove own" on storage.objects for delete to authenticated
  using (bucket_id = 'shared-songs' and exists (select 1 from public.shares s
    where s.id::text = (storage.foldername(objects.name))[1] and s.user_id = (select auth.uid())));
