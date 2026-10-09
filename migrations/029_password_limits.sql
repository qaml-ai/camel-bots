-- Password sign-in's limits (src/api/passwords.ts): each wrong or unknown sign-in is a row per scope it counts in,
-- `ip` (the client's address), `ip_email` (that address and the email tried) and `email` (a much higher backstop), so
-- nobody can lock an account out from one address. Rows older than an hour go. They replace user_passwords' own
-- counters, which locked the account for everyone.

create table password_failures (
  scope text not null check (scope in ('ip', 'ip_email', 'email')),
  key text not null,
  at timestamptz not null default now()
);
create index password_failures_key on password_failures (scope, key, at);

alter table user_passwords drop column failures, drop column failed_at;
