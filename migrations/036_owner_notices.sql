-- Telling owners their own app's bot went offline (src/ops/owner-notices.ts; docs/operations/owner-notices.md).
--   users.email: the verified email Discord gave at sign-in (the `email` scope), or null. Only for these notices.
--   users.notify_offline: false once the owner turns the notices off (the account menu).
--   app_incidents: one row per time an own app that runs a bot is down (needs_token, disabled, or its gateway offline
--     or reconnecting), from when it was first seen down until it is ready and connected again (`recovered`), or it no
--     longer runs that bot (closed quietly). At most one open per app. Kept when the app is removed, as the ledger is.
--   owner_notices: every attempt to tell the owner, per incident, kind (offline, recovered) and channel (dm, email):
--     sent, unreachable (Discord 50007: camel can't DM them), failed (tried again, three times at most) or skipped
--     (opted out, or told about this app lately). A row that isn't `failed` settles that channel for that incident.

alter table users add column email text;
alter table users add column notify_offline boolean not null default true;

create table app_incidents (
  id bigserial primary key,
  app text not null,
  owner text not null,
  bot text not null,
  reason text not null check (reason in ('needs_token', 'disabled', 'offline')),
  -- When it went down: the status change, or the gateway state's since.
  since timestamptz not null,
  opened_at timestamptz not null default now(),
  resolved_at timestamptz,
  recovered boolean
);
create unique index app_incidents_open on app_incidents (app) where resolved_at is null;

create table owner_notices (
  id bigserial primary key,
  incident bigint not null references app_incidents (id),
  user_id text not null,
  app text not null,
  kind text not null check (kind in ('offline', 'recovered')),
  channel text not null check (channel in ('dm', 'email')),
  result text not null check (result in ('sent', 'unreachable', 'failed', 'skipped')),
  detail text,
  at timestamptz not null default now()
);
create index owner_notices_incident on owner_notices (incident);
create index owner_notices_user_app on owner_notices (user_id, app, at);
