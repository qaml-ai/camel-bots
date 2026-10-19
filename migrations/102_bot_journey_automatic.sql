-- Automatic journey measurement no longer reads or writes permission choices.
-- Retain the old columns for nodes still running the previous build during a rolling deploy.
-- Unknown is a compatibility default, not a fabricated user grant. Historical rows stay unchanged.
alter table bot_journey_visitors alter column analytics_consent set default 'unknown';
alter table bot_journey_visitors alter column ads_consent set default 'unknown';
alter table bot_journey_accounts alter column analytics_consent set default 'unknown';
alter table bot_journey_accounts alter column ads_consent set default 'unknown';

create or replace view bot_journey_funnel as
select a.account_ref, a.signup_at,
  coalesce(a.first_touch->>'source', 'unknown') as first_source,
  coalesce(a.first_touch->>'medium', 'unknown') as first_medium,
  a.first_touch->'campaign'->>'utm_campaign' as first_campaign,
  a.signup_touch->'campaign'->>'utm_campaign' as signup_campaign,
  case when not a.acquisition_known then 'unavailable' when a.first_touch is null then 'pending' else 'complete' end as capture_quality,
  min(e.occurred_at) filter (where e.name = 'bot_created') as bot_created_at,
  min(e.occurred_at) filter (where e.name = 'bot_added_to_server') as bot_added_to_server_at
from bot_journey_accounts a left join bot_journey_events e using (user_id)
where not a.is_internal
group by a.user_id;
