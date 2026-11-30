set local lock_timeout = '5s';
create table bot_image_assets (
  id text primary key check (id ~ '^ast_[a-z2-7]{26}$'),
  bot_id text not null,
  name text not null check (name ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  content_type text not null check (content_type in ('image/png', 'image/jpeg')),
  width integer not null check (width between 1 and 2048),
  height integer not null check (height between 1 and 2048),
  check (width * height <= 3000000),
  draw_width integer not null check (draw_width between 1 and 2048),
  draw_height integer not null check (draw_height between 1 and 2048),
  check (draw_width * draw_height <= 3000000),
  size_bytes integer not null check (size_bytes between 1 and 5242880),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  object_key text not null,
  moderation_id text not null,
  moderation_sexual numeric not null,
  created_by text not null,
  created_at timestamptz not null default now()
);
create unique index bot_image_assets_bot_name on bot_image_assets (bot_id, name);
