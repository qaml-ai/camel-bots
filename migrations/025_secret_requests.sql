-- A Discord app's client secret camel-builder asked its person for (src/api/builder.ts, request_client_secret): the
-- person pastes it on a page of this app (/client-secret/<id>, the call's url input), which sends it here
-- (POST /api/builder/secret-requests/:id), never to camelRun or the model. It is checked with Discord and sealed as the
-- app's Settings do (DiscordApps.setClientSecret); then this app answers the input.
--   builder_secret_requests.id: base64url(sha256(secret:<agent>:<the call's idempotency key>)), 32 characters.
--   builder_secret_requests.agent: the owner's camel-builder agent whose input it answers.
--   builder_secret_requests.app: the app it is for (the request goes with it).
--   builder_secret_requests.fulfilled_at: when the secret was set (then closed).

create table builder_secret_requests (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  app text not null references discord_apps (application_id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  fulfilled_at timestamptz
);
create index builder_secret_requests_owner on builder_secret_requests (owner);
