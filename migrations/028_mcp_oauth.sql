-- The app's MCP endpoint (/mcp) and the OAuth 2.1 server it signs in with (src/api/oauth.ts), and password sign-in for
-- accounts an operator makes (scripts/reviewer-account.ts):
--   user_passwords: an account's email and scrypt hash; there is no sign-up, only the operator's script writes here.
--     `failures` and `failed_at` limit wrong passwords per account.
--   sessions.discord_tokens: null for a session signed in with a password (it has no Discord account).
--   mcp_grants: a person's consent to one OAuth client; deleting it revokes every token it issued.
--   mcp_tokens: authorization codes, access and refresh tokens, by the sha256 of the token (never the token).
--     A code's `data` is its request (client, redirect, PKCE challenge, owner); a used refresh token's, its successor.

create table user_passwords (
  user_id text primary key references users (id) on delete cascade,
  email text not null unique,
  hash text not null,
  failures integer not null default 0,
  failed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table sessions alter column discord_tokens drop not null;

create table mcp_grants (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  client_id text not null,
  client_name text not null,
  created_at timestamptz not null default now(),
  used_at timestamptz
);
create index mcp_grants_owner on mcp_grants (owner);

create table mcp_tokens (
  sha256 text primary key,
  kind text not null check (kind in ('code', 'access', 'refresh')),
  grant_id text references mcp_grants (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  data jsonb
);
create index mcp_tokens_expires on mcp_tokens (expires_at);
