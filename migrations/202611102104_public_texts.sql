-- A missing row uses the text built from the bot's released version.
create table bot_public_texts (
  bot text not null references app_bots (bot) on delete cascade,
  kind text not null check (kind in ('terms', 'privacy')),
  body text not null check (length(body) between 1 and 20000),
  updated_by text not null,
  updated_at timestamptz not null default now(),
  primary key (bot, kind)
);

alter table bot_public_reports add column page text not null default 'about'
  check (page in ('about', 'terms', 'privacy'));

-- Track a Camel link's history independently of team blocks and other edits.
alter table bot_public_links add column ever_public boolean not null default false;
update bot_public_links set ever_public = "on" or changed_at > made_at;

-- An on code kept on attach is already the own-app page's address.
update bot_public_links l set ever_public = false from discord_bots d
  where d.bot = l.bot and d.app is not null and l."on";
-- Dead Camel codes are refused by page() and replaced, with history, at the next owner's read.
