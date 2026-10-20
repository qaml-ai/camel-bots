-- The About me line test (src/discord/bio-test.ts; the ops `bio_test` tool, src/ops/bio-test.ts): 1 in 5 of Camel's
-- app's servers show "Made with camelAI. Try /camel create" at the end of their bots' About me, the rest the usual line.
--   bio_tests: one row per split (its salt): when the first node with it on started, and when the first one with it off
--     started after that (null while it's on). A stop is for good: turning the test back on takes a new salt, so a new
--     test. The readout counts its weeks from started_at.
--   camel_create_runs: one row per /camel create, from anyone: who (null once their account is deleted), the server it
--     was run in (null in DMs and group DMs; cleared after 90 days, as bot events' members are), whether Camel's app was
--     in that server then (`app_installed`; false when it ran from someone's own apps, a user install), what that
--     server's About me ended with then (`shown`: camel-create, the test's line; control, the usual one; null, no bot's
--     look there, so camelBot's own About me, or not a server), and whether it made their account (`new_account`:
--     users.signup_ref is camel-create then). Web sign-ups' servers are part 2's signup_servers
--     (112_signup_context.sql), which the readout reads too.

-- The foreign key takes a share row exclusive lock on users for a moment: waiting 5 s at most, a deploy behind a long
-- transaction fails fast instead (072_get_help.sql says how).
set local lock_timeout = '5s';

create table bio_tests (
  salt text primary key,
  started_at timestamptz not null default now(),
  stopped_at timestamptz
);

create table camel_create_runs (
  id bigserial primary key,
  user_id text references users (id) on delete set null,
  guild text,
  app_installed boolean,
  shown text,
  new_account boolean not null,
  at timestamptz not null default now()
);
create index camel_create_runs_at on camel_create_runs (at);
