-- Agreeing to camelBot's Terms of Service and Privacy Policy (src/shared/legal.ts: their URLs, and TERMS_VERSION, the
-- Terms' date). One row per person and version: the first agreement stays, with when and how.
--   terms_agreements.via: signin, the sign-in page's button (src/api/auth.ts); dialog, the web app's one-time dialog
--     (POST /api/me/terms); mcp, Allow on the MCP consent page (src/api/oauth.ts); discord, I agree on the card in
--     camelBot's DMs (src/app/builder-dm.ts, 103_builder_dm_waiting.sql). Nothing else about the request is kept (no
--     IP address).
--   oauth_states.terms_version: the version the sign-in page's button agreed to (GET /auth/discord?agree=, from a page of
--     the app itself), until Discord sends the person back and it is recorded; null for every other sign-in.

-- Two brief locks: the create table's foreign key takes a share row exclusive lock on users (every request that writes
-- users.last_seen_at waits behind it, and it behind any long transaction on users), and the alter table an access
-- exclusive lock on oauth_states, which every sign-in writes. lock_timeout covers both: waiting 5 s at most, a deploy
-- behind a long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table terms_agreements (
  user_id text not null references users (id) on delete cascade,
  version text not null,
  via text not null check (via in ('signin', 'dialog', 'mcp', 'discord')),
  agreed_at timestamptz not null default now(),
  primary key (user_id, version)
);

alter table oauth_states add column terms_version text;
