set local lock_timeout = '5s';

-- Take the locks in release order and fail fast behind a long transaction (072_get_help.sql).
-- Whether the watch or follow is for other people (their servers, or DMs from someone who is neither
-- the owner nor an editor, per forOthers in src/app/dispatcher.ts). They share half of each bot's
-- and owner's limits. Once the owner's side asks for it, it stays the owner's. Older rows count as the owner's.
alter table twitch_follows add column others boolean not null default false;
alter table bot_feeds add column others boolean not null default false;
