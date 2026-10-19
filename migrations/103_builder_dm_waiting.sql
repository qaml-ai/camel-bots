-- What someone sent camelBot in their DMs (src/app/builder-dm.ts) before they agreed to the Terms of Service and
-- Privacy Policy as they are now (terms_agreements, src/shared/legal.ts). A DM for camel-builder, or /camel create,
-- from someone who hasn't gets a card with I agree, and what they sent waits here: sent to camel-builder as one
-- message once they click (whichever node takes the click), and deleted then. Nothing reaches camelRun before.
--   builder_dm_waiting: one row per DM (or /camel create) waiting, in order (id). channel and message: the DM's.
--     text: its words, text files sent along read in, as the DM would send them. attachments: the rest of its files,
--     what sending needs ([{ url, filename, content_type, size }]). greet: /camel create without an idea, whose
--     greeting is posted once they agree. A day at most: older rows are deleted now and then (Discord's file links
--     expire too).

-- The foreign key takes a share row exclusive lock on users for a moment (every request that writes
-- users.last_seen_at waits behind it, and it behind any long transaction on users): waiting 5 s at most, a deploy
-- behind a long transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table builder_dm_waiting (
  id bigserial primary key,
  owner text not null references users (id) on delete cascade,
  channel text not null,
  message text not null,
  text text not null default '',
  attachments jsonb not null default '[]',
  greet boolean not null default false,
  created_at timestamptz not null default now()
);
create index builder_dm_waiting_owner on builder_dm_waiting (owner, id);
create index builder_dm_waiting_created on builder_dm_waiting (created_at);
