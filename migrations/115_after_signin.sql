-- What happens right after a sign-up (docs/operations/observability.md, "After a sign-up"), so the watcher's funnel_drop
-- and the ops connector's after_signin tool say where a new account really stopped. Where it came from is its source
-- (src/ops/queries.ts SIGNUP_SOURCE_SQL), not kept here.
--   users.app_booted_at: the first time the web app started for them, signed in (POST /api/me/booted). Null: it never
--     did since this release (an account from before then gets its first one at its next visit).
--   oauth_states.start: the browser a sign-in started in, kept until Discord sends the person back: started (page: a
--     page of this site; link: from anywhere else), device (phone, tablet, desktop, unknown) and inApp (the app whose
--     own browser it was, when its User-Agent says so). Never the User-Agent itself.
--   ops_events_after_signin: the after-sign-up readouts look up one person's events of these kinds (src/ops/after-signin.ts);
--     without it, a flood of other events made them scan the kind's whole 14 days per person.

-- The alter tables take an access exclusive lock on users and oauth_states, each for a moment (every signed-in request
-- writes users.last_seen_at, every sign-in oauth_states), and the index a share lock on ops_events while it is built
-- (writes to it wait; recording one never fails the request): waiting 5 s at most for each, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table users add column app_booted_at timestamptz;
alter table oauth_states add column start jsonb;

create index ops_events_after_signin on ops_events (subject, kind, at)
  where kind in ('signin_completed', 'app_booted', 'app_error', 'mcp_consent', 'create_flow_step');
