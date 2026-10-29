-- Twitch go-live alerts (src/app/twitch.ts): bots hear Twitch channels go live and offline through camel's one Twitch
-- app's EventSub webhooks.
--   twitch_follows: the channels each bot hears: its released manifest's `twitch.channels` ('manifest', replaced on
--     each release) and those its code followed (ctx.twitch.follow, 'dynamic'), with the events it wants. The login is
--     looked up once (broadcaster_id; null while unknown, or when Twitch has no such channel, looked up again daily).
--   twitch_subscriptions: camel's EventSub subscriptions, one per event type and channel however many bots hear it.
--   twitch_lease: which node reconciles the two (one at a time, for a couple of minutes).

create table twitch_follows (
  bot text not null,
  login text not null,
  source text not null check (source in ('manifest', 'dynamic')),
  events text[] not null,
  broadcaster_id text,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (bot, login)
);
create index twitch_follows_broadcaster on twitch_follows (broadcaster_id);
create index twitch_follows_login on twitch_follows (login);

create table twitch_subscriptions (
  id text primary key,
  type text not null,
  broadcaster_id text not null,
  status text not null,
  created_at timestamptz not null default now(),
  unique (type, broadcaster_id)
);

create table twitch_lease (
  id integer primary key check (id = 1),
  node text not null,
  until timestamptz not null
);
