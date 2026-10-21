-- Where accounts are from, and their language, for the team (the ops connector's users and signups_daily tools, the
-- dashboard's Growth tab) and for showing the app in each person's own language later. Both are null for accounts from
-- before this release until their next sign-in on the website.
--   users.country: the ISO 3166-1 alpha-2 code (US, BR) Cloudflare puts in CF-IPCountry on a sign-in with Discord on
--     the website (src/api/auth.ts, countryOf in src/api/signup-context.ts). Set by the first such sign-in that has one,
--     which is the one that makes the account for every web sign-up, and never changed after. Null: no web sign-in since
--     this release (accounts made in Discord, by a DM to camelBot or /camel create, until their first), or Cloudflare
--     didn't know the country (XX) or the address was Tor's (T1). Never the address itself.
--   users.locale: the language of their Discord app (en-US, pt-BR, es-419, fr), as Discord's GET /users/@me says it at
--     each web sign-in (identify scope), so it stays current; an account made from a Discord interaction (/camel create,
--     a button) starts with that interaction's. Null: not known yet (an account made by a DM to camelBot, until its
--     first web sign-in). A value that doesn't look like a locale is dropped and keeps the one stored.

-- Adding columns takes an access exclusive lock on users for a moment (no rewrite: no defaults). Every signed-in
-- request writes users.last_seen_at: waiting 5 s at most, a deploy behind a long transaction fails fast instead
-- (072_get_help.sql says how).
set local lock_timeout = '5s';

alter table users add column country text, add column locale text;
