-- What happens right after a sign-up (docs/operations/observability.md, "After a sign-up"), so the watcher's funnel_drop
-- and the ops connector's after_signin tool say where a new account really stopped.
--   users.signup_via: how the account was made. web: a sign-in with Discord on the website, back to the web app or an
--     install link; mcp: a sign-in with Discord for the MCP consent page (the ChatGPT app connecting); discord: a DM to
--     camelBot or /camel create, with no web sign-in. Null for accounts from before this release.
--   users.app_booted_at: the first time the web app started for them, signed in (POST /api/me/booted). Null: it never
--     did since this release (an account from before then gets its first one at its next visit).
--   oauth_states.start: the browser a sign-in started in, kept until Discord sends the person back: started (page: a
--     page of this site; link: from anywhere else), device (phone, tablet, desktop, unknown) and inApp (the app whose
--     own browser it was, when its User-Agent says so). Never the User-Agent itself.

-- The alter tables take an access exclusive lock on users and oauth_states, each for a moment (every signed-in request
-- writes users.last_seen_at, every sign-in oauth_states): waiting 5 s at most, a deploy behind a long transaction fails
-- fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table users add column signup_via text check (signup_via in ('web', 'mcp', 'discord'));
alter table users add column app_booted_at timestamptz;
alter table oauth_states add column start jsonb;
