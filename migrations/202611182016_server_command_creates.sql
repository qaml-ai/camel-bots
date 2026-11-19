-- Page-driven creates on Camel's app survive unbind/rebind, but disappear with the bot.
set local lock_timeout = '5s';
create table bot_server_command_creates (
  bot_id text not null references app_bots (bot) on delete cascade,
  guild_id text not null,
  day date not null default (now() at time zone 'UTC')::date,
  creates integer not null,
  primary key (bot_id, guild_id, day)
);

-- A lifecycle enqueue must not reset Discord's daily-create cooldown.
alter table server_command_syncs add column retry_after timestamptz;

create index bot_server_commands_guild on bot_server_commands (guild_id, bot_id);
