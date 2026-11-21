set local lock_timeout = '5s';

alter table app_dm_stops
  alter column code drop not null,
  add column stopped_at timestamptz not null default now(),
  add column stopped_by text,
  add column reason text,
  add column trigger jsonb;

-- Old nodes still read this deadline during the rollout.
delete from app_dm_stops where app = 'camel' and until <= now();
update app_dm_stops set stopped_at = until - interval '1 hour',
  until = case when app = 'camel' then timestamptz '9999-12-31 00:00:00+00' else until end;

update ops_events e set detail = coalesce(detail, '{}') || '{"alert":"pending"}'::jsonb
from app_dm_stops s where s.app = 'camel' and e.kind = 'app_dms_stopped'
  and e.subject = s.app and e.at = s.stopped_at;
