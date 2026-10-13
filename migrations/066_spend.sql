-- Spend, for the team's dashboard (the ops tool `spend`, src/ops/spend.ts; docs/operations/observability.md, "Spend"):
-- what camelBots' AI cost each UTC day, and who and what it went to. Money and days only, never a prompt or a reply.
--   builder_spend_daily: what a person's camel-builder turns cost a UTC day, its workers' included, one row per agent
--     (an agent made again mid-day has a row of its own; the day's is their sum). Their agent's camelRun spend limit
--     counts it, set afresh (counting from zero) on each day's first message (Builder.admit), so no past day was kept
--     anywhere. 'limit': read from that counter, with what earlier limits that day counted (spend_before): as a message
--     is let through (what was spent before it), just before a new day's first message resets it, by the watcher every
--     round for those writing in the last minutes, and once the day is over (`closed`: its last reading). An agent's day
--     only grows, so a reading is kept when it is the highest. 'unread': a day closed without a reading (the agent gone,
--     or its read refused for days): what earlier limits that day counted, if anything. 'history': rebuilt once from the
--     person's camel-builder history in camelRun (backfillBuilderSpend), for days no counter reading has: each model
--     response's cost by the UTC day it came, a worker's by the day it reported. It leaves out summaries of long chats
--     and audio transcribed, so it can read a little low. A reading of the counter replaces it; it replaces 'unread'.
--   camelrun_usage_daily: camelRun's own meter (GET /v1/usage): AI spend per UTC day, model and kind (turn, compaction,
--     transcription, image), the whole tenant's (staging's and dev's too: they share it). What its monthly cap counts.
--     Written as the watcher reads it each round; its first read goes back a year. ops_state 'camelrun_usage' keeps the
--     first day read (before it: unknown, not nothing).
--   profiler_spend_daily: the bot profiler's spend per UTC day (its month's, against its cap, stays ops_state
--     'profiler_spend'). Seeded from its bot_insight events: ops_events keeps 14 days, and it began on 2026-10-12.
--   ops_state 'spend_capture_from': the UTC day this release began reading builder spend as it goes (from this day on,
--     every day's is read; before it, only each person's last day was still on their counter).
--   bot_ai_spend_day, builder_preview_spend_day: the window's days across bots and people.

create table builder_spend_daily (
  owner text not null references users (id) on delete cascade,
  day date not null,
  agent text not null,
  usd numeric not null default 0,
  source text not null check (source in ('limit', 'unread', 'history')),
  closed boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (owner, day, agent)
);
create index builder_spend_daily_day on builder_spend_daily (day);

create table camelrun_usage_daily (
  day date not null,
  model text not null,
  kind text not null,
  responses bigint not null default 0,
  input bigint not null default 0,
  output bigint not null default 0,
  cache_read bigint not null default 0,
  cache_write bigint not null default 0,
  cost numeric not null default 0,
  platform_cost numeric not null default 0,
  updated_at timestamptz not null default now(),
  primary key (day, model, kind)
);

create table profiler_spend_daily (
  day date primary key,
  usd numeric not null default 0
);
insert into profiler_spend_daily (day, usd)
select (at at time zone 'utc')::date, sum((detail->>'costUsd')::numeric) from ops_events
where kind = 'bot_insight' and jsonb_typeof(detail->'costUsd') = 'number'
group by 1 having sum((detail->>'costUsd')::numeric) > 0;

insert into ops_state (key, value) values ('spend_capture_from', to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD'))
on conflict (key) do nothing;

create index bot_ai_spend_day on bot_ai_spend (day);
create index builder_preview_spend_day on builder_preview_spend (day);
