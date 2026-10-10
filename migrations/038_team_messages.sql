-- Replies from the camel-bots team to a user (src/api/team-messages.ts): written by an operator (scripts/ops.ts reply,
-- POST /ops/reply), usually about one of their issue reports, and given to them through camel-builder without a turn
-- of its own: shown in their builder chat (the web chat's next load; in a DM, just before camel-builder's next reply),
-- and put before their next message to camel-builder, quoted as the team's.
--   team_messages.owner: who it is for. Gone with the user.
--   team_messages.report: the issue report it answers, or null.
--   team_messages.author: which operator wrote it (said by the operator; never shown to the user).
--   team_messages.seen_at: when it was first shown to them (the web chat loaded it, or the DM posted it).
--   team_messages.delivered_at: when it went to camel-builder with their message: once, never again.

create table team_messages (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  report text references issue_reports (id) on delete set null,
  text text not null,
  author text not null,
  created_at timestamptz not null default now(),
  seen_at timestamptz,
  delivered_at timestamptz
);
create index team_messages_pending on team_messages (owner, created_at) where delivered_at is null;
create index team_messages_report on team_messages (report);
