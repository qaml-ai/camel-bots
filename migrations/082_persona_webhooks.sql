-- Webhook personas (src/discord/personas.ts; docs/discord-ui.md, "Several camel bots in one server"): in a server with
-- two or more camel bots on the shared app, a bot's channel messages go through a webhook of the app's, under the
-- bot's own name and picture. Expand-only: code from before this never reads these.
--   discord_webhooks: one webhook per channel (never a thread: a thread's messages go through its parent's), shared by
--     the bots that post there. `token` is sealed with the token vault (vault.ts), bound to the webhook's id. A channel
--     where Discord refused to make one (no Manage Webhooks, 15 webhooks already, a kind of channel without them) has
--     `webhook` null, `refused` (permission, full or unavailable) and `refused_at`: it is tried again 6 hours later, or
--     when the app's roles change there.
--   discord_sent.webhook: the webhook a bot's message went through (null: as the app), which edits and deletes use.
--   discord_sent.nonce: a handler's message's nonce, for a webhook's: Discord enforces nonces only on the app's own
--     sends, so a retried event finds its earlier webhook message here instead of posting it again.
create table if not exists discord_webhooks (
  channel text primary key,
  guild text not null,
  webhook text,
  token text,
  refused text,
  refused_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists discord_webhooks_guild on discord_webhooks (guild);

alter table discord_sent add column if not exists webhook text, add column if not exists nonce text;
create unique index if not exists discord_sent_nonce on discord_sent (nonce) where nonce is not null;
