-- FEBCloud library index. Apply this migration in the Supabase SQL editor.
-- One row represents one playable video file. Signed playback URLs are never stored.
create table if not exists public.febcloud_library_files (
  id bigserial primary key,
  tmdb_id bigint not null,
  media_type text not null check (media_type in ('movie', 'tv')),
  title text not null,
  year integer,
  share_key text not null,
  folder_id bigint,
  file_id bigint not null,
  file_name text not null,
  file_size bigint,
  season_number integer,
  episode_number integer,
  library_type text not null check (library_type in ('movies', 'tv')),
  scanned_at timestamptz not null default now(),
  unique (share_key, file_id)
);

create index if not exists febcloud_library_lookup_movie
  on public.febcloud_library_files (tmdb_id, media_type)
  where media_type = 'movie';

create index if not exists febcloud_library_lookup_episode
  on public.febcloud_library_files (tmdb_id, media_type, season_number, episode_number)
  where media_type = 'tv';

create index if not exists febcloud_library_scanned_at
  on public.febcloud_library_files (scanned_at desc);

alter table public.febcloud_library_files enable row level security;
-- Access is server-side only through the Supabase service/secret key.
