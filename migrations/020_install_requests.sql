-- Adding a bot to Discord from the chat (src/api/builder.ts, request_install): camel-builder's call waits on a url input
-- at <public url>/bots/<bot>/add?request=<id>, which starts Discord's one screen; once the install callback binds the
-- bot (src/api/api.ts), this app answers that input.
--   builder_install_requests.id: base64url(sha256(<agent>:<the call's idempotency key>)), 32 characters.
--   builder_install_requests.agent: the owner's camel-builder agent whose input it answers.
--   builder_install_requests.guild: the server Discord's screen starts on (else the one last used).
--   builder_install_requests.fulfilled_at, fulfilled_guild, fulfilled_channel: where the bot was added, once it was.
-- oauth_states.next: where a sign-in started from a page that needs one (GET /bots/:id/add) goes back to.

create table builder_install_requests (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  bot text not null references app_bots (bot) on delete cascade,
  guild text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  fulfilled_at timestamptz,
  fulfilled_guild text,
  fulfilled_channel text
);
create index builder_install_requests_owner on builder_install_requests (owner);

alter table oauth_states add column next text;
