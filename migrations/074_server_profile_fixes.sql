-- Server profiles (src/discord/server-profiles.ts, migrations/053): when each bot was really added, and a name Discord
-- refused. Expand-only: code from before this (a deploy's old task, or one a rollback leaves running) reads these
-- tables as it did, and created_at is never null.
--   discord_bindings.created_at: 053 gave every binding made before it 053's own time, so in a server whose bots were
--     all added before then the look shown was decided by bot id. Now the best time on record, from bot_bound
--     (ops_events since migration 035 on Oct 10, recorded for each add to a channel, kept 14 days): its first one
--     for that bot and server, before 053.
--   discord_bindings.added_known: false where nothing says when (created_at keeps 053's time, an upper bound, for the
--     old code): a bot made before 035 with no bot_bound in that server, so added before adds were recorded. Such a
--     binding sorts first; the page never says a date. Bindings made since 053 keep their time, known.
--   What stays a guess: for a bot made after 035 (and within the 14 days) every add was recorded, so its first
--     bot_bound is when it was added, unless that event was dropped (120 events a minute per node) or it was bound
--     by scripts/release.ts (/internal/bind, which records none): then 053's time is kept as an upper bound. For a bot
--     made before 035, its first bot_bound in a server is an upper bound (it may have been added before). Whether a
--     bot was on its own app when bound isn't recorded, so such adds count the same. A bot removed and added again
--     before 053 counts from its first add.
--   Servers where two or more bots have a look are worked out again (the queue sends Discord only what differs).
--   guild_bot_profiles.nick_refused: Discord refused the name (camel lacks Change Nickname there) and everything else
--     was applied. refused_roles: camel's roles there then, as Discord last said them, so a change to them or to one
--     of those roles (or @everyone) tries the name again (src/discord/gateway.ts). Servers whose last try was refused
--     under 053 are tried again, which records it so.
-- Both are due in 5 minutes, not now: by then the old task of a deploy has stopped (the new task starts first), so it's
-- this code that applies them.
-- A database that ran this while it was 073_server_profile_fixes (before main's 072_get_help) starts too: its columns
-- are there already, and its add times aren't worked out again (bot_bound events older than 14 days are gone by now).

set local lock_timeout = '10s';

alter table discord_bindings add column if not exists added_known boolean not null default true;

with made as (select applied_at from schema_migrations where name = '053_server_profiles.sql'),
recorded as (select greatest(applied_at, now() - interval '14 days') as since from schema_migrations where name = '035_ops.sql'),
first_bound as (
  select subject as bot, detail->>'guild' as guild, min(at) as at from ops_events
  where kind = 'bot_bound' and at <= (select applied_at from made) group by 1, 2
),
legacy as (
  select g.guild, g.bot, f.at as first_at, coalesce(a.created_at >= (select since from recorded), false) as all_recorded
  from discord_bindings g left join app_bots a using (bot) left join first_bound f on f.bot = g.bot and f.guild = g.guild
  where g.created_at <= (select applied_at from made)
)
update discord_bindings g set created_at = coalesce(l.first_at, g.created_at), added_known = l.first_at is not null or l.all_recorded
from legacy l where l.guild = g.guild and l.bot = g.bot
  and not exists (select from schema_migrations where name = '073_server_profile_fixes.sql');

alter table guild_bot_profiles add column if not exists nick_refused boolean not null default false, add column if not exists refused_roles text[];

insert into guild_bot_profiles (guild, seq, due_at)
select g.guild, 1, now() + interval '5 minutes' from discord_bindings g join discord_bots d using (bot) join bot_profiles p using (bot)
where d.app is null group by g.guild having count(*) > 1
on conflict (guild) do update set seq = guild_bot_profiles.seq + 1, due_at = coalesce(guild_bot_profiles.due_at, now() + interval '5 minutes');

update guild_bot_profiles set seq = seq + 1, due_at = coalesce(due_at, now() + interval '5 minutes')
where error like 'Discord didn''t let camel change its %';

set local lock_timeout to default;
