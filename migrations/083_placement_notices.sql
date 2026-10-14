-- placement_notices: each owner notice that their published bot has nowhere to answer (in no channel, or under its own
-- app in no server of its channels; src/ops/owner-notices.ts `deliverPlacement`), one row per bot and channel (dm or
-- email): a bot is told about once, ever. `pending` while it sends (claimed first, so a crash never tells them twice),
-- then sent, unreachable (a DM Discord won't deliver), failed or skipped (opted out).

create table placement_notices (
  bot text not null,
  user_id text not null,
  kind text not null,
  via text not null check (via in ('dm', 'email')),
  result text not null check (result in ('pending', 'sent', 'unreachable', 'failed', 'skipped')),
  detail text,
  at timestamptz not null default now(),
  primary key (bot, via)
);
