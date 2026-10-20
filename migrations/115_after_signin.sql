-- What happens right after a sign-up (docs/operations/observability.md, "After a sign-up"), so the watcher's funnel_drop
-- and the ops connector's after_signin tool say where a new account really stopped.
--   users.signup_via: how the account was made. web: a sign-in with Discord on the website, back to the web app or an
--     install link; mcp: a sign-in with Discord for the MCP consent page (the ChatGPT app connecting); discord: a DM to
--     camelBot or /camel create, with no web sign-in. Null: not known (before this release, and not inferred below).
--   users.signup_via_inferred: true when signup_via was inferred below for an account from before this release, rather
--     than recorded as the account was made.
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

alter table users
  add column signup_via text check (signup_via in ('web', 'mcp', 'discord')),
  add column signup_via_inferred boolean,
  add column app_booted_at timestamptz;
alter table oauth_states add column start jsonb;

create index ops_events_after_signin on ops_events (subject, kind, at)
  where kind in ('signin_completed', 'app_booted', 'app_error', 'mcp_consent', 'create_flow_step');

-- Accounts made since 2026-10-13, inferred from what is on record, in this order (best effort; the rest stay null):
--   discord: no Discord @handle, which only a web sign-in records (a DM or /camel create made the account), and never
--     a signed-in web request (an early web account from before the handle was recorded, 072, has one);
--   mcp: an MCP grant (the ChatGPT app) made within 15 minutes of the account, while it is on record (revoking a grant,
--     or a refresh token used twice, deletes it), or camel-builder messages from the ChatGPT app and none from the web;
--   web: a create-flow step (ops_events: 14 days), or camel-builder messages from the web chat.
-- A last-seen time alone tells nothing: the MCP consent page is a signed-in web request too.
update users u set signup_via = inferred.via, signup_via_inferred = true
from (
  select v.id, case
      when v.username is null and v.last_seen_at is null then 'discord'
      when exists (select 1 from mcp_grants g where g.owner = v.id and g.resource = 'bots' and g.created_at < v.created_at + interval '15 minutes')
        or (exists (select 1 from builder_daily d where d.owner = v.id and d.source = 'mcp')
          and not exists (select 1 from builder_daily d where d.owner = v.id and d.source = 'web')) then 'mcp'
      when exists (select 1 from ops_events e where e.subject = v.id and e.kind = 'create_flow_step')
        or exists (select 1 from builder_daily d where d.owner = v.id and d.source = 'web') then 'web'
    end as via
  from users v
  where v.signup_via is null and v.created_at >= '2026-10-13' and v.id not like 'pw\_%'
) inferred
where inferred.id = u.id and inferred.via is not null;
