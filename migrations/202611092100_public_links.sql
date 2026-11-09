-- A link anyone can post, for bots on Camel's app (docs/design/public-add-link.md). Its owner turns it on; anyone who
-- manages a Discord server adds the bot there through it, with no camelBots account.

-- The bot's link: bots.camelai.com/b/<code>. One per bot. Off keeps the row (and its code, so turning it back on
-- brings the same link back); New link replaces the code, and the old one stops working.
create table bot_public_links (
  bot text primary key references app_bots (bot) on delete cascade,
  code text not null unique,
  "on" boolean not null default true,
  made_by text not null,
  made_at timestamptz not null default now(),
  changed_at timestamptz not null default now()
);

-- Servers a bot was added to through its link: "other servers". Their events spend from the bot's guest AI bucket
-- (`guest:<bot>`), never its owner's credits, and they get only the capabilities their managers agreed to: the
-- permissions Discord returned when they added it (or granted later through the link), `permissions`. A row goes when
-- the bot leaves that server, and when its owner or an editor adds it there themselves (then it is theirs).
create table bot_public_servers (
  bot text not null references app_bots (bot) on delete cascade,
  guild text not null,
  -- The Discord user who added it, from Discord's identify scope (null if Discord didn't say).
  added_by text,
  added_by_name text,
  permissions bigint not null default 0,
  added_at timestamptz not null default now(),
  primary key (bot, guild)
);
create index bot_public_servers_guild on bot_public_servers (guild);

-- Servers its owner (or an editor, or the team) removed it from, so the link can't add it there again.
create table bot_public_blocks (
  bot text not null references app_bots (bot) on delete cascade,
  guild text not null,
  -- users.id of who removed it, or 'team'.
  blocked_by text not null,
  blocked_at timestamptz not null default now(),
  primary key (bot, guild)
);

-- Reports from the public page. Never the reporter's identity: a hash of their address only limits repeats.
create table bot_public_reports (
  id bigserial primary key,
  bot text not null references app_bots (bot) on delete cascade,
  reason text not null,
  detail text,
  reporter text,
  at timestamptz not null default now()
);
create index bot_public_reports_bot on bot_public_reports (bot, at desc);
