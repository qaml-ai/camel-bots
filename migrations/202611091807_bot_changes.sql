-- Who changed what on a bot (src/api/bot-changes.ts), for the team's investigations of bugs and abuse: read by
-- `scripts/ops.ts changes <bot>`, `scripts/ops.ts bot <bot>` (its latest) and the ops connector's bot_changes tool.
-- One row per change: the bot, who made it (person: users.id of the signed-in person; for camel-builder or a shared
-- bot's manager agent, the person it worked for; null when nobody did, as an automatic template update), how (via:
-- web, camel-builder, manager, mcp or discord; null: not known), what (kind) and a small detail (ids, and old and
-- new values only when short, as a name or an emoji). Never a message, a prompt, code, a setting's value or a
-- secret's value: secret names only.
-- Kept 90 days (BOT_CHANGES_RETENTION_DAYS, pruned hourly by the watcher). A deleted bot's rows go with it (Bots.erase),
-- as its logs and events do. No foreign key: a row is written after the change, outside its transaction, and must not
-- fail it.

create table bot_changes (
  id bigserial primary key,
  bot text not null,
  person text,
  via text,
  kind text not null,
  detail jsonb,
  at timestamptz not null default now()
);
create index bot_changes_bot on bot_changes (bot, id);
-- What one person changed, across bots (an editor who joined strangers' bots).
create index bot_changes_person on bot_changes (person, id) where person is not null;
create index bot_changes_at on bot_changes (at);
