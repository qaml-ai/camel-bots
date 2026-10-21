-- A first bot started on the MCP consent page (src/api/oauth.ts, src/api/mcp.ts startFirstBuild): what the person
-- typed in "What should your first bot do?" goes to camel-builder as Allow is pressed, before the app they connected
-- has called anything. One per account ever (the primary key), so builder budget isn't spent again on people who leave.
--   bot: the bot made for it; request_id: camel-builder's turn (null: it couldn't be started, and idea is kept for
--     the first tool call to say so).
--   idea: the person's words (secrets hidden), only while the turn couldn't be started; cleared when claimed.
--   claimed_at: the first tool call from any of the person's MCP grants, which answers `building` with the bot and
--     the turn. Never claimed: the person connected and left.
-- first_user_notices.kind gains win_back (src/ops/first-user-notices.ts): one DM or email to someone whose first bot is
-- built and who never came back to the app (claimed_at null, no message to camel-builder since). Off unless
-- MCP_WIN_BACK=on.

-- The check constraint's swap takes an access exclusive lock on first_user_notices for a moment: waiting 5 s at most.
set local lock_timeout = '5s';

create table mcp_first_builds (
  owner text primary key references users (id) on delete cascade,
  bot text,
  request_id text,
  idea text,
  started_at timestamptz not null default now(),
  claimed_at timestamptz
);
create index mcp_first_builds_unclaimed on mcp_first_builds (started_at) where claimed_at is null;

alter table first_user_notices drop constraint first_user_notices_kind_check;
alter table first_user_notices add constraint first_user_notices_kind_check check (kind in ('follow_up', 'first_user', 'win_back'));
