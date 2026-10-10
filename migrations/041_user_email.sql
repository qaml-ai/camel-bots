-- Reaching people by email (src/api/user-email.ts): owner notices, and the team's replies when an operator asks.
--   users.email_source: where users.email came from: 'discord' (the verified email Discord gave at sign-in) or 'link'
--     (one they typed in their account settings and confirmed by a link we emailed). Discord's never replaces a link's.
--   users.email_checked_at: the last sign-in that had Discord's `email` scope (it gave a verified email or none). Null:
--     they signed in before camel asked for it, so signing in again may give it (the web's banner offers that).
--   users.email_off_at: when they unsubscribed from all camel bots email (the link in every email, or their settings).
--   users.email_prompt_dismissed_at: when they closed the web's "confirm your email" banner.
--   email_verifications: a typed address waiting for its link to be opened: the token's SHA-256 only, a day at most.
--   team_messages.emailed_at: when the reply was emailed too (scripts/ops.ts reply --email).

alter table users add column email_source text check (email_source in ('discord', 'link'));
alter table users add column email_checked_at timestamptz;
alter table users add column email_off_at timestamptz;
alter table users add column email_prompt_dismissed_at timestamptz;
update users set email_source = 'discord', email_checked_at = updated_at where email is not null;

create table email_verifications (
  token_hash text primary key,
  user_id text not null references users (id) on delete cascade,
  email text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz
);
create index email_verifications_user on email_verifications (user_id, created_at);

alter table team_messages add column emailed_at timestamptz;
