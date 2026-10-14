-- What camel-builder was told about problems with the person's bots (src/ops/owner-notices.ts `appNews`), one row per
-- problem, so each leads the person's next message once: `needs_token:<app>:<token generation>`, `deleted:<app>`,
-- `hidden:<bot>:<channel>:<since, ms>` (a channel the bot is added to that its app can't view).

create table builder_app_news (
  owner text not null references users (id) on delete cascade,
  key text not null,
  at timestamptz not null default now(),
  primary key (owner, key)
);
