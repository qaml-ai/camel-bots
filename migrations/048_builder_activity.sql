-- camel-builder's use and people's active days, kept for good for the team's dashboard (src/ops/activity.ts,
-- docs/operations/observability.md). ops_events keeps a builder_send only 14 days, and builder_sends a day, so every
-- figure read from them stopped at 14 days. Counts and days only, never what anyone wrote.
--   builder_daily: messages a user sent camel-builder (each one Builder.admit let through), by UTC day and where from:
--     the web chat ('web'), a Discord DM ('dm') or the ChatGPT app ('mcp'). 'history': rebuilt once from the user's
--     camel-builder history in camelRun, for the days before their first counted one (backfillBuilderHistory).
--   user_days: the UTC days a user was active: a signed-in web request (written with users.last_seen_at) or a message
--     to camel-builder (the days rebuilt from history too). For retention.

create table builder_daily (
  owner text not null references users (id) on delete cascade,
  day date not null,
  source text not null check (source in ('web', 'dm', 'mcp', 'history')),
  messages integer not null default 0,
  primary key (owner, day, source)
);
create index builder_daily_day on builder_daily (day);

create table user_days (
  owner text not null references users (id) on delete cascade,
  day date not null,
  primary key (owner, day)
);
create index user_days_day on user_days (day);
