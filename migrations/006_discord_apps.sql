-- Bring-your-own Discord apps (src/discord/apps.ts): a user's own Discord application, which serves one of their bots
-- with its own name, avatar, top-level commands and presence instead of the shared camel app.
--   discord_apps: the application, its bot user, what Discord last said of its profile, and its bot token, sealed
--     (src/discord/vault.ts). token_generation goes up with every new token, so a 401 seen with an old token never
--     marks a newer one bad.
--   discord_bots.app: the app a bot runs under (null: the shared camel app); an app serves at most one bot.

create table discord_apps (
  application_id text primary key,
  owner text not null references users (id),
  bot_user_id text not null,
  -- The bot user's username, avatar and banner hashes, and the application's description, as Discord last said.
  name text not null,
  avatar text,
  banner text,
  description text not null default '',
  -- Ed25519 key (hex) that verifies its interactions at /interactions/<application_id>.
  public_key text not null,
  -- Application flags as Discord last said: which privileged intents it has (message content).
  flags bigint not null default 0,
  token text not null,
  token_generation integer not null default 1,
  status text not null check (status in ('ready', 'needs_token', 'disabled')),
  -- Why it is not ready, in words for its owner.
  status_detail text,
  -- Its custom status on Discord (the gateway's presence), or null for none.
  activity text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index discord_apps_owner on discord_apps (owner);

alter table discord_bots add column app text references discord_apps (application_id);
create unique index discord_bots_app on discord_bots (app) where app is not null;
