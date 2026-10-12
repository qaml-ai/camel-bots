-- Which concrete model served each of bots' built-in AI calls (src/app/models.ts): ctx.ai's stateless runs (kind 'ai')
-- and agents' turns (kind 'agent'), from camelRun's usage.models. Kept a week (the watcher prunes it hourly); the ops
-- `models` view and the watcher's model_fallback check read it. Names and counts only, never prompts.
--   profile: the camelRun model profile the call named (null: none, camelRun's default).
--   model: the model that answered most of it; models: every model that answered, with its responses.
--   primary_model: the profile's first model when the call was made; fallback: that model answered none of it.
create table ai_model_calls (
  id bigserial primary key,
  at timestamptz not null default now(),
  bot text not null,
  kind text not null,
  profile text,
  model text not null,
  models jsonb not null,
  primary_model text,
  fallback boolean not null default false
);
create index ai_model_calls_at on ai_model_calls (at);
create index ai_model_calls_profile_at on ai_model_calls (profile, at);

-- The model each agent definition was last saved with in camelRun (null: not recorded), so the reconcile that moves
-- released bots' agents onto their profile touches only the definitions not on it yet.
alter table bot_agent_definitions add column model text;
