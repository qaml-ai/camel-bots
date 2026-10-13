-- A hard stop on a bot's destructive actions (src/discord/breaker.ts; docs/operations/moderation-breaker.md): past a
-- count in 10 minutes, the host refuses more of them for a cool-off.
--   discord_actions.n: how many things an action destroyed: 1, or a bulk delete's messages. The breaker sums it.
--   discord_actions_bot_at: over every row now, not only the done ones. The breaker counts an action from before
--     Discord is asked, so calls made at once can't all pass.
--   moderation_breakers: a bot's breaker, once it has tripped (its latest trip): what tripped it (`kind`: members,
--     channels, messages), with how many against which limit, where, and until when its destructive actions are
--     refused. Actions from before `until` don't count again, so setting it to now() lifts the stop cleanly.
--     `notified_at`: the owner was told (src/ops/owner-notices.ts), and `notice` how that went.

alter table discord_actions add column n integer not null default 1;
drop index discord_actions_bot_at;
create index discord_actions_bot_at on discord_actions (bot, at);

create table moderation_breakers (
  bot text primary key references discord_bots (bot) on delete cascade,
  kind text not null,
  count integer not null,
  max integer not null,
  guild text not null,
  tripped_at timestamptz not null default now(),
  until timestamptz not null,
  trips integer not null default 1,
  notified_at timestamptz,
  notice text
);
