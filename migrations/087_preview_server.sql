-- preview_server: what a bot made of the test server in its earlier previews (#225), per test data generation, so a
-- later run finds it (src/app/preview-server.ts): roles it made (`role`, value the role), channels and threads it made
-- (`channel`, value its label and whether it is a channel), and the roles it gave people (`member`, id
-- "<user>:<role>"). A reset starts a new generation, and drops the old one's.

create table preview_server (
  bot text not null references app_bots (bot) on delete cascade,
  generation integer not null,
  kind text not null check (kind in ('role', 'channel', 'member')),
  id text not null,
  value jsonb not null default '{}',
  at timestamptz not null default now(),
  primary key (bot, generation, kind, id)
);
