-- First-party acquisition and confirmed milestones. No Google or vendor delivery.
create table bot_journey_visitors (
  visitor_id uuid primary key,
  first_touch jsonb,
  latest_touch jsonb,
  latest_ad_touch jsonb,
  pending_touch jsonb,
  capture_quality text not null default 'pending' check (capture_quality in ('complete', 'pending', 'unavailable')),
  consent_observed_at timestamptz not null default now(),
  analytics_consent text not null check (analytics_consent in ('granted', 'denied', 'unknown')),
  ads_consent text not null check (ads_consent in ('granted', 'denied', 'unknown')),
  ga_client_id text,
  ga_session_id text,
  updated_at timestamptz not null default now()
);
create table bot_journey_accounts (
  user_id text primary key references users (id) on delete cascade,
  account_ref uuid not null unique,
  visitor_id uuid references bot_journey_visitors (visitor_id) on delete set null,
  active_visitor_id uuid references bot_journey_visitors (visitor_id) on delete set null,
  acquisition_after timestamptz,
  first_touch jsonb,
  signup_touch jsonb,
  signup_ad_touch jsonb,
  conversion_touch jsonb,
  conversion_ad_touch jsonb,
  acquisition_known boolean not null default true,
  ga_client_id text,
  ga_session_id text,
  signup_at timestamptz not null,
  consent_observed_at timestamptz not null default now(),
  analytics_consent text not null,
  ads_consent text not null,
  is_internal boolean not null default false
);
create table bot_journey_events (
  sequence bigserial primary key,
  event_id uuid not null unique,
  user_id text references users (id) on delete cascade,
  visitor_id uuid references bot_journey_visitors (visitor_id) on delete cascade,
  name text not null check (name in ('bot_builder_arrived', 'bot_account_created', 'bot_created', 'bot_added_to_server')),
  occurred_at timestamptz not null default now(),
  payload jsonb not null,
  sent_at timestamptz,
  withdrawn_at timestamptz,
  unique (user_id, name)
);
create index bot_journey_pending on bot_journey_events (sequence) where sent_at is null;
-- The authenticated OAuth state carries attribution through the Discord redirect.
alter table oauth_states add column journey_visitor_id uuid;

-- One row per account for the acquisition funnel; unknown stays distinct from direct.
create view bot_journey_funnel as
select a.account_ref, a.signup_at,
  coalesce(a.first_touch->>'source', 'unknown') as first_source,
  coalesce(a.first_touch->>'medium', 'unknown') as first_medium,
  a.first_touch->'campaign'->>'utm_campaign' as first_campaign,
  a.signup_touch->'campaign'->>'utm_campaign' as signup_campaign,
  case when not a.acquisition_known then 'unavailable' when a.first_touch is null then 'pending' else 'complete' end as capture_quality,
  min(e.occurred_at) filter (where e.name = 'bot_created') as bot_created_at,
  min(e.occurred_at) filter (where e.name = 'bot_added_to_server') as bot_added_to_server_at
from bot_journey_accounts a left join bot_journey_events e using (user_id)
where not a.is_internal and a.analytics_consent = 'granted'
group by a.user_id;
