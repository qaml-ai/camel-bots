-- Bots deleted in the last 48 hours, for their owner's camel-builder (src/api/bots.ts `remove`, src/api/builder.ts):
-- which bot and its name, and how (`via`: page, its Settings in the web app; builder, camel-builder's delete_bot with
-- the person's approval). camel-builder is told of one deleted on its page once, leading the person's next message
-- (`told_at`). Rows older than 48 hours are deleted at the next bot's deletion, and never read.

create table deleted_bots (
  bot text primary key,
  owner text not null references users (id) on delete cascade,
  name text not null,
  via text not null check (via in ('page', 'builder')),
  deleted_at timestamptz not null default now(),
  told_at timestamptz
);
create index deleted_bots_owner on deleted_bots (owner, deleted_at);
create index deleted_bots_deleted_at on deleted_bots (deleted_at);
