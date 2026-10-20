-- The front door (the signed-out page at bots.camelai.com/), counted by UTC day (src/api/front-door.ts; the ops
-- connector's front_door_daily tool): views, and presses of its Sign in with Discord. Counts only: never who. An event
-- is a name in code (src/shared/front-door.ts), not checked here, so a new one needs no migration. Kept for good: a row
-- a day per event.
create table front_door_days (
  day date not null,
  event text not null,
  count bigint not null default 0,
  primary key (day, event)
);
