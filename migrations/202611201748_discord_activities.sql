-- Discord Activities (docs/design/pages.md §5): a bot's pages shown inside Discord, in the Activity iframe.
--   activity_sessions: one person in one running Activity (Discord's instance), signed in through the Embedded App
--     SDK. `id` is the sha256 (hex) of the bearer the shell holds for an hour; the bearer itself is never stored.
--     `discord_token` is that person's Discord access token, sealed (src/discord/vault.ts, context
--     `activity:<id>`), kept to read their servers for page rights; it never reaches bot code or a log. `bot` is null
--     until the Activity knows which bot to show (the person picks one when it can't tell).
--   activity_launches: a press of a bot's "open in Discord" button (custom_id `act:…`). The next session that person
--     starts in that channel opens that bot and page. Read only for a few minutes after the press.
--   activity_instances: the bot a running Activity shows to people who join it without pressing a button. The first
--     session that settles on a bot sets it; nothing changes it after.
--   discord_apps.activity_seen_at: when an own app's Activity last signed someone in, which proves its URL mapping
--     and client secret work (the owner's checklist on the Dashboard tab).
-- Rows of the first two go a day after they end (the sweep in src/api/activity.ts); instances go with their sessions.

create table activity_sessions (
  id text primary key,
  app text not null,
  instance text not null,
  user_id text not null,
  guild text,
  channel text,
  bot text references discord_bots (bot) on delete cascade,
  page text,
  discord_token text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index activity_sessions_instance on activity_sessions (app, instance);
create index activity_sessions_expires on activity_sessions (expires_at);

create table activity_launches (
  app text not null,
  guild text not null,
  channel text not null,
  user_id text not null,
  bot text not null references discord_bots (bot) on delete cascade,
  page text,
  at timestamptz not null default now()
);
create index activity_launches_lookup on activity_launches (app, channel, user_id, at desc);

create table activity_instances (
  app text not null,
  instance text not null,
  bot text not null references discord_bots (bot) on delete cascade,
  page text,
  guild text not null,
  channel text not null,
  set_by text not null,
  at timestamptz not null default now(),
  primary key (app, instance)
);

alter table discord_apps add column activity_seen_at timestamptz;
