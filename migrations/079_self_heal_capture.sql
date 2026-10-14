-- Self-healing bots, phase 0 (src/ops/heal.ts; docs/operations/self-heal.md). Expand-only: code from before this never
-- reads these tables.
--   bot_event_payloads: the event a handler received (`capturePayload`: the interaction's token, the delivery and an
--     alarm's claim left out, attachments as metadata without their URL, text scrubbed of tokens, emails and keys),
--     for every failed event and a sample of successful ones (2 per bot, kind and name a UTC day), so a fix can be
--     replayed against what failed and what worked. Written with the event's bot_events row (Dispatcher.record); kept
--     3 days (the watcher prunes it). For the team only: no owner's API and no team tool reads it, only counts of it.
--   permission_notices: each owner notice that their bot's sends were refused for Missing Permissions (50013;
--     src/ops/owner-notices.ts `deliverPermissions`), one row per channel (dm or email) of a notice: who, which bot,
--     the Discord channels it named and the permission, how it went. `pending` while it sends (claimed first, so a
--     crash never tells them twice), then sent, unreachable (a DM Discord won't deliver), failed or skipped (opted out).

create table bot_event_payloads (
  event_id bigint primary key,
  bot text not null,
  kind text not null,
  name text,
  ok boolean not null,
  payload jsonb not null,
  at timestamptz not null default now()
);
create index bot_event_payloads_sample on bot_event_payloads (bot, kind, name, at) where ok;
create index bot_event_payloads_at on bot_event_payloads (at);

create table permission_notices (
  id bigserial primary key,
  bot text not null,
  user_id text not null,
  channels text[] not null,
  permission text,
  via text not null check (via in ('dm', 'email')),
  result text not null check (result in ('pending', 'sent', 'unreachable', 'failed', 'skipped')),
  detail text,
  at timestamptz not null default now()
);
create index permission_notices_bot on permission_notices (bot, at);
