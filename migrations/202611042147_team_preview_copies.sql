-- Team members can choose different preview servers without changing a teammate's test context.
create table team_preview_copies (
  bot text not null references app_bots(bot) on delete cascade,
  owner text not null references users(id) on delete cascade,
  guild text,
  chosen_at timestamptz not null default now(),
  primary key (bot, owner)
);
