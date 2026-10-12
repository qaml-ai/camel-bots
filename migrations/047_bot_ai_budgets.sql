-- Owners set their bots' daily AI budgets (src/app/budgets.ts), up to a cap, with every change kept:
--   app_bots.ai_daily_usd: the bot's own daily budget in USD (UTC day), or null for the default (AI_DAILY_USD, $1).
--     Set to at most BOT_AI_BUDGET_MAX_USD ($5). An owner's bots together also stop at OWNER_AI_DAILY_MAX_USD ($20).
--   bot_ai_spend.limited_at: the first time today an AI call of the bot's was refused or stopped for the bot's budget
--     (or its owner's ceiling): the bot page's notice and the watcher's bot_budget finding.
--   bot_ai_budget_changes: who changed a bot's budget, when, from what (the budget it had then, the default included)
--     to what, and from where (web, builder).

alter table app_bots add column ai_daily_usd numeric check (ai_daily_usd >= 0);
alter table bot_ai_spend add column limited_at timestamptz;

create table bot_ai_budget_changes (
  id bigserial primary key,
  bot text not null,
  owner text not null,
  actor text not null,
  via text not null check (via in ('web', 'builder')),
  previous_usd numeric not null,
  daily_usd numeric not null,
  at timestamptz not null default now()
);
create index bot_ai_budget_changes_bot on bot_ai_budget_changes (bot, id);
