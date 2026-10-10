-- The builder's daily spend limit set again mid-day when the budget changes (Builder.admit):
--   builder_agents.spend_usd: the daily budget (BUILDER_LIMITS.dailyUsd, or BUILDER_DAILY_USD) the agent's camelRun
--     spendLimit was last set for. A different budget, raised or lowered, sets the limit again at the next message.
--   builder_agents.spend_before: what the agent spent today under the limits set before the current one (camelRun
--     counts a new limit's spend from zero), so the day's total stays whole.

alter table builder_agents add column spend_usd numeric, add column spend_before numeric not null default 0;
