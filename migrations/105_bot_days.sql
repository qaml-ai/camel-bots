-- Bots' days in use and lives, kept for good for the team's dashboard (src/ops/activity.ts, the actives and bot_cohorts
-- tools). Deleting a bot (Bots.remove) deletes its bot_events, bot_versions and app_bots row, so a bot given up on and
-- deleted fell out of every figure and retention looked better than it was. These outlive the bot. Counts and days only.
--   bot_days: one row per UTC day a bot was in use, as the dashboard's "Bots used" counts it: an event USAGE_SQL
--     (src/ops/queries.ts) calls 'used' or 'quiet'; heard, failed-only and untracked ones don't count. owner: app_bots'
--     then, so the team's bots stay the team's once it is gone. Rolled up from bot_events (rollUpBots, on the watcher's
--     rounds, back to the first event once), and a deleted bot's last days by Bots.remove before its events go.
--   bot_lifetimes: each bot's owner, when it was made (app_bots.created_at), when it first went live (its first
--     bot_versions row; null: never) and when it was deleted (null: it is still here). Written by the same rollup and
--     by Bots.remove. Bots deleted before this release are gone with their events: not here.
-- No foreign key to app_bots: a bot's rows stay when it is deleted. Its owner's go with their account, as user_days'.

-- The foreign keys take a share row exclusive lock on users for a moment: waiting 5 s at most, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table bot_days (
  bot text not null,
  owner text not null references users (id) on delete cascade,
  day date not null,
  primary key (bot, day)
);
create index bot_days_day on bot_days (day);
create index bot_days_owner on bot_days (owner);

create table bot_lifetimes (
  bot text primary key,
  owner text not null references users (id) on delete cascade,
  created_at timestamptz not null,
  first_live_at timestamptz,
  deleted_at timestamptz
);
create index bot_lifetimes_first_live on bot_lifetimes (first_live_at);
create index bot_lifetimes_owner on bot_lifetimes (owner);
