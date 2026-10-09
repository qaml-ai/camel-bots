-- Bug reports and feedback about camel-bots itself, sent by camel-builder for its person (src/api/issue-reports.ts,
-- report_issue), and emailed to the team (ISSUE_REPORT_TO). Stored first; the email goes after, and again on failure.
--   issue_reports.id: base64url(sha256(<agent>:<the call's idempotency key>)), 16 characters: the call made again
--     finds its report instead of making a second one.
--   issue_reports.owner: whose camel-builder sent it (the rate limit counts by it). Null once the user is gone.
--   issue_reports.kind, summary, details: what the agent wrote.
--   issue_reports.context: what this app attached itself, never from the call's arguments: the user (id, name), the
--     bot (id, name, when named and theirs), the agent, the release (version, sha), the node, the turn's recent tool
--     calls and errors.
--   issue_reports.emailed_at: when the email was sent; null until then.
--   issue_reports.email_attempts, email_claimed_until, email_error: the tries so far (3 at most), the node sending it
--     now and until when (no other sends it meanwhile), and the last failure.

create table issue_reports (
  id text primary key,
  owner text references users (id) on delete set null,
  kind text not null check (kind in ('bug', 'feedback')),
  summary text not null,
  details text,
  context jsonb not null,
  created_at timestamptz not null default now(),
  emailed_at timestamptz,
  email_attempts integer not null default 0,
  email_claimed_until timestamptz,
  email_error text
);
create index issue_reports_owner on issue_reports (owner, created_at);
create index issue_reports_unsent on issue_reports (created_at) where emailed_at is null;
