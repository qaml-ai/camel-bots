-- A bot's safety limits, raised by its owner for that bot alone (src/shared/safety-limits.ts; the web app's Settings →
-- Safety limits): its moderation and role actions a minute, whether those past it wait for room, and the moderation
-- breaker's limit for each kind (docs/operations/moderation-breaker.md). No row: the defaults.
--   bot_safety_limits: the limits now (`limits`: {moderationPerMinute, queue, breaker: {members, channels, …}}), who
--     set them (an app user's id) and when. Set back to the defaults, the row goes.
--   bot_safety_limit_changes: every change, kept: what it was set to (null: back to the defaults), by whom, when.

create table bot_safety_limits (
  bot text primary key references discord_bots (bot) on delete cascade,
  limits jsonb not null,
  set_by text not null,
  set_at timestamptz not null default now()
);

create table bot_safety_limit_changes (
  id bigserial primary key,
  bot text not null references discord_bots (bot) on delete cascade,
  limits jsonb,
  set_by text not null,
  at timestamptz not null default now()
);
create index bot_safety_limit_changes_bot on bot_safety_limit_changes (bot, at);
