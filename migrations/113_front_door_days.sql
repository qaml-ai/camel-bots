-- The front door (bots.camelai.com/ signed out: the sign-in page), counted by UTC day (src/api/front-door.ts; the ops
-- connector's front_door_daily tool): its views and Sign in with Discord presses, by how the visit came (direct, ref,
-- referrer, retry: src/shared/front-door.ts). Counts only: never who, nor which site or link. Events and sources are
-- names in code, not checked here, so a new one needs no migration. Kept for good: a row a day per event and source.
create table front_door_days (
  day date not null,
  event text not null,
  source text not null,
  count bigint not null default 0,
  primary key (day, event, source)
);
