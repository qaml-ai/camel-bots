-- A person's own daily AI budget, when the team gives them more (or less) than everyone's (src/app/ai.ts, botDailyUsd):
--   users.ai_daily_usd: USD per UTC day for each of their bots, in place of AI_DAILY_USD; null: AI_DAILY_USD. Set with
--     scripts/ops.ts budget (POST /ops/budget).

alter table users add column ai_daily_usd numeric;
