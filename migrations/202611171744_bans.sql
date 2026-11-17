-- Bans by the camelBots team (src/app/bans.ts, docs/operations/bans.md). A banned account can't sign in, build or
-- earn credits, and every bot it owns is banned. A banned bot is paused (app_bots.paused), and nothing turns it back
-- on until it is unbanned. Unbanning clears these; bans keeps every ban and unban.
alter table users add column banned_at timestamptz, add column ban_reason text, add column banned_by text;
alter table app_bots add column banned_at timestamptz, add column ban_reason text, add column banned_by text;

-- Every ban and unban, kept when a ban is lifted. `target`: a user id (a Discord id, so an account not made yet can be
-- banned: it can never be made) or a bot id. `account`: for a bot banned or unbanned with its owner's account, that
-- account. `detail`: what the ban did, as ids (servers it was taken out of, editors removed).
create table bans (
  id bigserial primary key,
  kind text not null check (kind in ('user', 'bot')),
  target text not null,
  action text not null check (action in ('ban', 'unban')),
  reason text not null default '',
  by text not null,
  via text not null,
  account text,
  detail jsonb,
  at timestamptz not null default now()
);
create index bans_target on bans (kind, target, id desc);
