-- The About me line test (src/discord/bio-test.ts; the ops `bio_test` tool, src/ops/bio-test.ts): 1 in 5 of Camel's
-- app's servers show "Made with camelAI. Try /camel create" at the end of their bots' About me, the rest the usual line.
--   bio_tests: one row per split (its salt): when the first node with it on started, and when one with it off started
--     after that (null while it's on). The readout counts its weeks from started_at.
--   camel_create_runs: one row per /camel create, from anyone: who (null once their account is deleted), the server it
--     was run in (null in DMs and group DMs), what that server's About me ended with then (`shown`: camel-create, the
--     test's line; control, the usual one; null, no bot's look there, so camelBot's own About me, or not a server), and
--     whether it made their account (`new_account`: users.signup_ref is camel-create then). Kept for good: a row a run.
--     Web sign-ups' servers are part 2's signup_servers (claude/signup-context), read by the readout once it exists.

create table bio_tests (
  salt text primary key,
  started_at timestamptz not null default now(),
  stopped_at timestamptz
);

create table camel_create_runs (
  id bigserial primary key,
  user_id text references users (id) on delete set null,
  guild text,
  shown text,
  new_account boolean not null,
  at timestamptz not null default now()
);
create index camel_create_runs_at on camel_create_runs (at);
