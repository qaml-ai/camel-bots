-- Server profiles (src/discord/server-profiles.ts, migrations/053): when each bot was really added, and a name Discord
-- refused.
--   discord_bindings.created_at: 053 gave every binding made before it 053's own time, so in a server whose bots were
--     all added before then the look shown was decided by bot id, and the page said they were added that day. Now
--     null where the real time isn't known, which nothing makes up: such a binding sorts first (it was there before
--     every time we know of), and the page says no date. It is known when every add of the bot is on record: a bot made
--     after ops_events began (migration 035, whose bot_bound is recorded for each add to a channel) and within their 14
--     days, whose first bot_bound for that server is when it was added there. Older bots' adds weren't recorded.
--     Bindings made since 053 keep the time they got. Servers where two or more bots have a look are worked out again
--     (the queue sends Discord only what differs, so nothing where the look shown stays the same).
--   guild_bot_profiles.nick_refused: Discord refused the name (camel lacks Change Nickname there) and everything else
--     was applied. refused_roles: camel's roles there then, as Discord last said them, so a change to them or to one
--     of those roles (or @everyone) tries the name again (src/discord/gateway.ts). Servers whose last try was refused
--     under 053 are tried again, which records it so.
-- Both are due in 5 minutes, not now: by then the nodes still running the code before this one have stopped (a deploy
-- starts the new task before stopping the old), so it's this code that applies them.

alter table discord_bindings alter column created_at drop not null;

with made as (select applied_at from schema_migrations where name = '053_server_profiles.sql'),
recorded as (select greatest(applied_at, now() - interval '14 days') as since from schema_migrations where name = '035_ops.sql'),
first_bound as (
  select subject as bot, detail->>'guild' as guild, min(at) as at from ops_events where kind = 'bot_bound' group by 1, 2
)
update discord_bindings g set created_at = (
  select f.at from first_bound f join app_bots a on a.bot = f.bot
  where f.bot = g.bot and f.guild = g.guild and f.at <= g.created_at and a.created_at >= (select since from recorded))
where g.created_at <= (select applied_at from made);

alter table guild_bot_profiles add column nick_refused boolean not null default false, add column refused_roles text[];

insert into guild_bot_profiles (guild, seq, due_at)
select g.guild, 1, now() + interval '5 minutes' from discord_bindings g join discord_bots d using (bot) join bot_profiles p using (bot)
where d.app is null group by g.guild having count(*) > 1
on conflict (guild) do update set seq = guild_bot_profiles.seq + 1, due_at = coalesce(guild_bot_profiles.due_at, now() + interval '5 minutes');

update guild_bot_profiles set seq = seq + 1, due_at = coalesce(due_at, now() + interval '5 minutes')
where error like 'Discord didn''t let camel change its %';
