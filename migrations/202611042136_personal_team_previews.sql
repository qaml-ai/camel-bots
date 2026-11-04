-- Negative generations keep each member's test state apart from legacy personal previews.
create sequence team_preview_generation as integer increment -1 minvalue -2147483648 maxvalue -1 start -1;
create table team_previews (
  bot text not null references app_bots(bot) on delete cascade,
  owner text not null references users(id) on delete cascade,
  generation integer not null default nextval('team_preview_generation'),
  primary key(bot,owner),
  unique(bot,generation)
);
