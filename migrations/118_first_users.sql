-- First real users (src/api/first-users.ts; docs/operations/owner-notices.md, "First real users"): helping each new bot
-- get its first users besides its owner. An A/B test, read with the ops connector's first_users tool.
--   bot_go_lives: one row per bot, from its first go-live (its first channel: Bots.bind), with where (guild, channel:
--     the one it was added to, or for every channel of a server the one its hello would go to), when, and its owner
--     then. `prior`: live before this release (a channel, an ops event bot_bound, or a day in use), so never offered
--     anything. No foreign key to app_bots: the row outlives the bot, for the readout.
--     `arm`: its owner's (first_users_owners), when they are in the test; null otherwise.
--     The hello at go-live (test arm only, once per bot): hello_via, where it was offered (builder: camel-builder's
--     chat, whose add card was the path, told to offer it once, at hello_told_at; elsewhere: the web's success screen
--     and a DM card from camelBot, or /camel add's private answer); offered_at, when it was first shown; posted_at,
--     copied_at and dismissed_at; hello_channel and hello_message, the post; posting_at, while a node posts it (claimed
--     first, so two nodes never both post it; a claim 2 minutes old is taken over). hello_dm: how the DM card went
--     (sent, unreachable, failed; capped: its owner had one in the last day), and hello_dm_channel and
--     hello_dm_message to settle it when the owner answers on the web.
--   first_users_owners: one row per owner, from their first bot's go-live after this release: their arm, by a salted
--     hash of their id (test: the hello at go-live and the day-3 follow-up; control: neither), and that bot. Owners
--     with a bot live before this release aren't in the test. hello_dm_at: their last hello DM card (one a day at most).

-- The foreign keys take a share row exclusive lock on users for a moment: waiting 5 s at most, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table bot_go_lives (
  bot text primary key,
  owner text references users (id) on delete cascade,
  guild text,
  channel text,
  live_at timestamptz not null default now(),
  prior boolean not null default false,
  arm text check (arm in ('test', 'control')),
  hello_via text check (hello_via in ('builder', 'elsewhere')),
  hello_told_at timestamptz,
  offered_at timestamptz,
  posted_at timestamptz,
  copied_at timestamptz,
  dismissed_at timestamptz,
  hello_channel text,
  hello_message text,
  posting_at timestamptz,
  hello_dm text check (hello_dm in ('sent', 'unreachable', 'failed', 'capped')),
  hello_dm_channel text,
  hello_dm_message text
);
create index bot_go_lives_owner on bot_go_lives (owner);
create index bot_go_lives_live_at on bot_go_lives (live_at) where not prior;

create table first_users_owners (
  user_id text primary key references users (id) on delete cascade,
  arm text not null check (arm in ('test', 'control')),
  bot text not null,
  enrolled_at timestamptz not null default now(),
  hello_dm_at timestamptz
);

-- Bots live before this release: in a channel now, added to one in the last 14 days (ops_events), or used on a day.
insert into bot_go_lives (bot, owner, live_at, prior)
select g.bot, b.owner, min(g.created_at), true from discord_bindings g join app_bots b using (bot) group by g.bot, b.owner
on conflict do nothing;
insert into bot_go_lives (bot, owner, live_at, prior)
select e.subject, b.owner, min(e.at), true from ops_events e join app_bots b on b.bot = e.subject
where e.kind = 'bot_bound' group by e.subject, b.owner
on conflict do nothing;
insert into bot_go_lives (bot, owner, live_at, prior)
select d.bot, d.owner, min(d.day)::timestamptz, true from bot_days d join users u on u.id = d.owner group by d.bot, d.owner
on conflict do nothing;
