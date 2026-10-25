-- One row per flooded bot; counts reset after an hour without shedding. No event content.
create table bot_overloads (
  bot text primary key,
  dropped bigint not null default 1,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  notified_at timestamptz,
  notice text
);
