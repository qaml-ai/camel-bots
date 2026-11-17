set local lock_timeout = '5s';

alter table app_dm_stops
  alter column until drop not null,
  alter column code drop not null,
  add column stopped_at timestamptz not null default now(),
  add column stopped_by text,
  add column reason text,
  add column trigger jsonb;

-- Preserve the original start time and keep a live Camel stop paused across the upgrade.
update app_dm_stops set stopped_at = until - interval '1 hour',
  until = case when app = 'camel' and until > now() then null else until end;

-- The previous watcher may already have emailed the live incident.
update ops_events e set detail = detail || jsonb_build_object('alert',
  case when exists (select 1 from ops_findings f where f.key = 'app_dms_stopped:' || e.id and f.emailed_at is not null)
    then 'sent' else 'pending' end)
from app_dm_stops s where s.app = 'camel' and s.until is null and e.kind = 'app_dms_stopped'
  and e.subject = s.app and e.at = s.stopped_at;

-- The DM caps exclude owner DMs and some replies. Keep the sending app even for those ledger entries.
alter table discord_actions add column dm_app text;

-- A shared bot's hello can go to a collaborator. Keep its recipient for later edits.
alter table bot_go_lives add column hello_dm_recipient text;
