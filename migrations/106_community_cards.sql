-- The camelAI community card (src/api/community-card.ts): after someone's first bot goes live, its page invites them to
-- the camelAI Discord, for half of them (an A/B test; the other half is the holdout). One row per person, from the
-- first time their first live bot's page opened while they could see it; kept past ops_events' 14 days, so the test
-- can be read later. No foreign key to app_bots: the row stays if the bot is deleted.
--   bucket: shown (the card shows) or holdout (it never does); a hash of their id, the same every time.
--   bot: their first live bot, whose page the card is on.
--   eligible_at: when that page first opened within the card's days; shown_at: when the card first showed (shown only).
--   closed: joined (Join the camelAI Discord) or dismissed (×), and closed_at when: it never shows again after either.

-- The foreign key takes a share row exclusive lock on users for a moment: waiting 5 s at most, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table community_cards (
  user_id text primary key references users (id) on delete cascade,
  bot text not null,
  bucket text not null check (bucket in ('shown', 'holdout')),
  eligible_at timestamptz not null default now(),
  shown_at timestamptz,
  closed text check (closed in ('joined', 'dismissed')),
  closed_at timestamptz
);
