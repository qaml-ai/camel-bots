-- What someone sent camelBot in their DMs (src/app/builder-dm.ts) before they agreed to the Terms of Service and
-- Privacy Policy as they are now (terms_agreements, src/shared/legal.ts). A DM for camel-builder, or /camel create,
-- from someone who hasn't gets a card with I agree, and what they sent waits here: sent to camel-builder as one
-- message once they click (whichever node takes the click), and deleted then. Nothing reaches camelRun before.
--   builder_dm_waiting: one row per DM (or /camel create) waiting, in order (id), 20 per person at most. channel: the
--     DM's. kind: message, a DM; idea, /camel create's idea (said back to them once they agree); greet, /camel create
--     without one (its greeting is posted once they agree). text: its words, text files sent along read in.
--     attachments: the rest of its files, what sending needs ([{ url, filename, content_type, size }]).
--     card: the Terms card posted for this wait (its message id), on the row that posted it; a wait with no card gets
--     one with its next DM. reminded_at: when its person was last told to click I agree first (once a minute at most).
--     23 hours at most: older rows are deleted hourly (Discord's file links expire after about a day).

-- The foreign key takes a share row exclusive lock on users for a moment (every request that writes
-- users.last_seen_at waits behind it, and it behind any long transaction on users): waiting 5 s at most, a deploy
-- behind a long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table builder_dm_waiting (
  id bigserial primary key,
  owner text not null references users (id) on delete cascade,
  channel text not null,
  kind text not null default 'message' check (kind in ('message', 'idea', 'greet')),
  text text not null default '',
  attachments jsonb not null default '[]',
  card text,
  reminded_at timestamptz,
  created_at timestamptz not null default now()
);
create index builder_dm_waiting_owner on builder_dm_waiting (owner, id);
create index builder_dm_waiting_created on builder_dm_waiting (created_at);
