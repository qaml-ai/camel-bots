-- Capability URLs, scoped to one bot. Payloads use the existing short-lived event_inbox.
create table bot_webhooks (
  bot text not null references app_bots(bot) on delete cascade,
  name text not null,
  token text not null,
  source text not null check (source in ('manifest', 'dynamic')),
  primary key (bot, name)
);
-- One counter per bot or owner, never one per request. Expired counters are pruned daily.
create table webhook_budgets (
  scope text primary key,
  minute timestamptz not null default date_trunc('minute', now()),
  requests integer not null default 0,
  day date not null default current_date,
  daily integer not null default 0
);
-- Undelivered webhook rows only (keys webhook:<bot>:<uuid>): admission counts them per bot and owner.
create index event_inbox_webhook_pending on event_inbox (key) where done_at is null and key like 'webhook:%';
