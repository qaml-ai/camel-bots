-- Get help (src/api/help.ts) and emails people add themselves (src/api/contact-email.ts).
--   users.contact_email(_verified_at): added and confirmed by code; only confirm writes it. Effective email =
--     coalesce(contact_email, email). users.username: Discord's @handle, written at sign-in.
--   email_codes: 6-digit codes, HMAC-hashed (key from SESSION_SECRET); 15 min, 5 tries; latest live one per user.
--     address: as typed (where the code went); address_key: its mailbox for the limits (lower case, no +tag).
--   issue_reports kind 'help': id is the public HR-XXXX; client_key the page's requestId; reply_email(_source) the
--     effective email when sent (null: none); emailed_at = internal email, confirm_emailed_at = confirmation.
alter table users
  add column username text,
  add column contact_email text,
  add column contact_email_verified_at timestamptz,
  add constraint users_contact_email_confirmed check ((contact_email is null) = (contact_email_verified_at is null));

create table email_codes (
  id bigserial primary key,
  user_id text not null references users (id) on delete cascade,
  address text not null,
  address_key text not null,
  code_hash text not null,
  attempts integer not null default 0,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  superseded_at timestamptz
);
create index email_codes_user on email_codes (user_id, created_at);
create index email_codes_address on email_codes (address_key, created_at);

alter table issue_reports drop constraint issue_reports_kind_check;
alter table issue_reports add constraint issue_reports_kind_check check (kind in ('bug', 'feedback', 'help'));
alter table issue_reports
  add column client_key text,
  add column reply_email text,
  add column reply_email_source text check (reply_email_source in ('discord', 'added')),
  add column confirm_emailed_at timestamptz,
  add constraint issue_reports_reply_source check ((reply_email is null) = (reply_email_source is null));
create unique index issue_reports_client_key on issue_reports (owner, client_key) where client_key is not null;
create index issue_reports_help_owner on issue_reports (owner, created_at) where kind = 'help';
