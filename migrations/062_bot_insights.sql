-- What published bots do, for the team's dashboard (src/ops/profiler.ts; the ops tool `bot_insights`): one row per bot,
-- written by the profiler on whichever node holds `ops:profiler`. Made from the bot's name and description and the
-- released version's manifest and bundle only, never drafts, notes or what its owner wrote to camel-builder. Approved
-- by the founder 2026-10-12. (Not bot_profiles: that name is the per-server display profiles'.)
--   version, input_hash, prompt_version, model, cost_usd, profiled_at: the insight's: which live version, from what (a
--     hash of the prompt's version, the model, the name, the description, the version's sources and its manifest),
--     by which model and at what cost, and when. Null until a run of the bot succeeds; a bot whose hash changed is
--     profiled again.
--   status: the latest try's outcome: done; refused (the model provider declined twice: risk is review,
--     model_refused); or failed, when the insight (if any) is an older one, kept as it was until a retry succeeds.
--   category, tags, risk_reasons: from fixed lists (the profiler drops anything else); summary: one AI-written line,
--     plain words with no mentions, ids, URLs, host names, keys, orders, or text echoed from the bot (else null).
--   features: what the bot uses, read from its manifest and bundle without the model.
--   risk: review ("needs a look") is for the dashboard only: nothing is emailed or enforced.
--   failed_hash, error, attempts, retry_at: the latest failure, until a run succeeds: the inputs it tried, why (clipped,
--     never shown), how many in a row, and when they are tried again (after 1, 2, 4 ... hours, at most a day; a bot
--     whose inputs change since is tried at once).
--   refused_hash: inputs the provider refused once, tried again a day later: only a second refusal of the same inputs
--     is the insight (refused, review), so a one-off refusal flags nothing.
-- The month's spend is ops_state 'profiler_spend'.

create table bot_insights (
  bot text primary key references app_bots (bot) on delete cascade,
  version integer,
  input_hash text,
  prompt_version integer,
  status text not null check (status in ('done', 'refused', 'failed')),
  category text check (category in ('moderation', 'staff', 'roleplay', 'support', 'economy', 'games', 'ai_chat', 'community', 'utility', 'starter', 'other')),
  tags text[] not null default '{}',
  summary text check (length(summary) <= 140),
  features text[] not null default '{}',
  risk text not null default 'none' check (risk in ('none', 'review')),
  risk_reasons text[] not null default '{}',
  model text,
  cost_usd numeric,
  profiled_at timestamptz,
  failed_hash text,
  error text,
  attempts integer not null default 0,
  retry_at timestamptz,
  refused_hash text,
  tried_at timestamptz not null default now()
);
create index bot_insights_review on bot_insights (bot) where risk = 'review';
