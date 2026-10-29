-- Outbound ctx.fetch counts only: no URL paths, queries, headers, bodies or errors.
-- Flushed by each node every minute; the watcher keeps 30 UTC days.
create table bot_fetch_hosts (
  day date not null,
  bot_id text not null references app_bots(bot) on delete cascade,
  domain text not null,
  first_seen timestamptz not null,
  calls bigint not null,
  ok bigint not null,
  auth bigint not null,
  rate_limited bigint not null,
  server_error bigint not null,
  network_error bigint not null,
  html_for_json bigint not null,
  primary key(day,bot_id,domain)
);
create index bot_fetch_hosts_bot on bot_fetch_hosts(bot_id);
