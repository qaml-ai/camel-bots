-- Shared public feeds. Cache and seen IDs are bounded in feeds.ts; orphan rows expire after a day.
create table feeds (
  url text primary key,
  items jsonb not null default '[]',
  seen jsonb not null default '{}',
  etag text,
  modified text,
  fetched_at timestamptz,
  touched_at timestamptz not null default now(),
  next_at timestamptz not null default now(),
  failures integer not null default 0,
  polls bigint not null default 0,
  failed_polls bigint not null default 0,
  last_status integer
);
create index feeds_due on feeds(next_at);
create table bot_feeds (
  bot text not null references discord_bots(bot) on delete cascade,
  url text not null references feeds(url) on delete cascade,
  name text,
  source text not null check (source in ('manifest', 'dynamic')),
  seeded boolean not null default false,
  primary key (bot, url)
);
create index bot_feeds_url on bot_feeds(url);
-- Fixed-window read quota shared across nodes, one current window per owner.
create table feed_reads (
  owner text primary key references users(id) on delete cascade,
  window_at timestamptz not null default now(),
  reads integer not null default 1
);
