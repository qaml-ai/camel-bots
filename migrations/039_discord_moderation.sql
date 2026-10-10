-- Moderation and roles for bots (ctx.discord.ban, addRole and the rest, src/discord/host.ts; the manifest's
-- `moderation` and `roles`).
--   discord_created gains kind 'role': the roles a bot made (createRole), which only it may edit or delete. A role's id
--     is in `channel` (the column is the made thing's id), found by name on a retry as a channel is.
--   discord_actions: every moderation and role action a bot took, keyed like a create (its event's delivery or tool
--     call, and its place in the handler), so a retried handler skips one already done. The row goes in before Discord
--     is asked, and is marked done once it answered. It is also the record the owner's logs point to and the watcher
--     counts (mass_moderation, src/ops/watcher.ts). Kept 30 days.

alter table discord_created drop constraint discord_created_kind_check;
alter table discord_created add constraint discord_created_kind_check check (kind in ('channel', 'thread', 'role'));

create table discord_actions (
  bot text not null references discord_bots (bot) on delete cascade,
  key text not null,
  guild text not null,
  action text not null,
  target text not null,
  reason text,
  done boolean not null default false,
  at timestamptz not null default now(),
  primary key (bot, key)
);
create index discord_actions_at on discord_actions (at);
create index discord_actions_bot_at on discord_actions (bot, at) where done;
