-- What kind of problem each watcher finding is (src/ops/watcher.ts CHECK_CLASS; docs/operations/observability.md,
-- "Classes"), which decides who hears of it:
--   platform_fault: ours, and breaking now (the shared gateway, the event inbox, API 5xx, camelRun spend at 80%):
--     emailed as it opens, and again when it resolves.
--   user_fault: a user's own code or own app (a handler failing, a token to paste again): the owner is who can fix it.
--   product_signal: how the product is used and where it rubs (the funnel, budgets, camel-builder's tool errors).
--   quiet: probably nothing wrong (a busy bot gone quiet).
-- All but platform_fault are emailed in the daily digest only.

alter table ops_findings add column class text check (class in ('platform_fault', 'user_fault', 'product_signal', 'quiet'));
update ops_findings set class = case
  when "check" in ('gateway', 'gateway_missing', 'inbox_backlog', 'inbox_retries', 'inbox_dropped', 'http_5xx') then 'platform_fault'
  when "check" = 'camelrun_spend' and severity = 'critical' then 'platform_fault'
  when "check" = 'guild_count' and severity = 'critical' then 'platform_fault'
  when "check" in ('bot_failures', 'app_status', 'app_gateway', 'app_loop', 'mass_moderation', 'missing_permissions') then 'user_fault'
  when "check" in ('silent_bot', 'slow_drain') then 'quiet'
  else 'product_signal' end;
alter table ops_findings alter column class set not null;
