-- What happens in people's DMs with the shared camel app, counted by UTC day (src/discord/dm-counts.ts; scripts/ops.ts
-- dms, the ops connector's dms tool): where their messages went (camel-builder, or a bot and how), what became of those
-- to bots (skipped, heard, failed), and the messages bots sent there. Counts only: never who, which bot or what was said.
-- A kind is a name in code (DM_KINDS), not checked here, so a new kind needs no migration. Kept for good: a row a day
-- per kind.
create table dm_counts (
  day date not null,
  kind text not null,
  count bigint not null default 0,
  primary key (day, kind)
);
