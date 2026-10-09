-- A Discord bot token camel-builder asked its person for (src/api/builder.ts, request_bot_token): the person pastes it
-- in a card in the chat, which sends it here (POST /api/builder/token-requests/:id), never to camelRun or the model.
-- The tool's call waits on a url input at <public url>/connect/<id>; once the token is in, this app answers that input.
--   builder_token_requests.id: base64url(sha256(<agent>:<the call's idempotency key>)), 32 characters: the call made
--     again (once answered) finds its row.
--   builder_token_requests.agent: the owner's camel-builder agent whose input it answers.
--   builder_token_requests.bot: the bot it is for, when camel-builder named one (a label: null once the bot is gone).
--   builder_token_requests.app: replace: the app given a new token; connect: the app connected, once it is. Null once
--     the app is gone (a replace then can't be answered).
--   builder_token_requests.purpose: connect (a new app) or replace (that app's token).
--   builder_token_requests.expires_at: as the input does, a day after it was asked.
--   builder_token_requests.claim, claimed_until: the attempt adding a token for it (a random token of its own), and
--     until when: no other token is taken meanwhile. A claim that lapsed can be taken over, and the attempt it was
--     taken from then changes nothing.
--   builder_token_requests.fulfilled_at: when the token was added (then closed); requires_code_grant: what Discord said
--     of the app then (its bot can't be added with a plain link while it is on).

create table builder_token_requests (
  id text primary key,
  owner text not null references users (id) on delete cascade,
  agent text not null,
  bot text references app_bots (bot) on delete set null,
  app text references discord_apps (application_id) on delete set null,
  purpose text not null check (purpose in ('connect', 'replace')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  claim text,
  claimed_until timestamptz,
  fulfilled_at timestamptz,
  requires_code_grant boolean
);
create index builder_token_requests_owner on builder_token_requests (owner);
