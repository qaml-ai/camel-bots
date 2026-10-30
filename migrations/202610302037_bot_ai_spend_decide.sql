-- The decide allowance's share of total AI cost; it does not use the bot's ordinary daily allowance.
alter table bot_ai_spend add column decide_usd numeric not null default 0;
