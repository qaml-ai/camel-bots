-- Operations (src/ops; docs/operations/observability.md): what the operator API (/ops/*, scripts/ops.ts) and the
-- watcher read beyond the product's own tables.
--   ops_events: things that until now were only log lines (a 5xx, a shared gateway's close or stall, a drain, a node's
--     start and release, a camel-builder tool error or budget hit, an own app's gateway change, a bot put in a channel,
--     an operator reading a user's builder messages). Metadata only, never message text or secrets. Kept 14 days.
--   ops_findings: what the watcher found wrong (src/ops/watcher.ts). One open row per key (the issue: a check and what
--     it is about); emailed when opened and again when resolved (no longer seen for a while). A one-off finding's key
--     is never opened twice.
--   ops_state: small values the watcher keeps (the last daily digest's day).
--   users.last_seen_at: the user's last signed-in request, written at most every 5 minutes.
--   bot_events_at: events by time, across bots (the operator API and the watcher read the last hours).

create table ops_events (
  id bigserial primary key,
  kind text not null,
  subject text,
  detail jsonb,
  node text,
  at timestamptz not null default now()
);
create index ops_events_kind_at on ops_events (kind, at);
create index ops_events_at on ops_events (at);

create table ops_findings (
  id bigserial primary key,
  key text not null,
  "check" text not null,
  severity text not null check (severity in ('warn', 'critical')),
  summary text not null,
  detail jsonb,
  opened_at timestamptz not null default now(),
  -- Not emailed before this (a finding that must last a while to matter); resolved before it, never emailed.
  notify_after timestamptz not null default now(),
  -- False for one-off findings (a funnel drop, a budget hit): they close quietly.
  notify_resolved boolean not null default true,
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  emailed_at timestamptz,
  resolved_emailed_at timestamptz
);
create unique index ops_findings_open on ops_findings (key) where resolved_at is null;
create index ops_findings_opened on ops_findings (opened_at);

create table ops_state (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table users add column last_seen_at timestamptz;

create index bot_events_at on bot_events (at);
