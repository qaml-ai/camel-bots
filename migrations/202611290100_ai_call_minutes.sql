-- ctx.ai's calls, one row per node and minute (src/app/ai.ts AiCallStats.flush; the watcher's ai_calls_failing reads
-- them). A Worker flushed one `ai_calls` ops_events row per invocation that called ctx.ai (up to ~560k rows a day); this
-- is one row a minute, added to in place.
create table ai_call_minutes (
  node text not null,
  minute timestamptz not null,
  ok integer not null default 0,
  failed integer not null default 0,
  bots jsonb not null default '[]',
  kinds jsonb not null default '{}',
  primary key (node, minute)
);
create index ai_call_minutes_minute on ai_call_minutes (minute);
