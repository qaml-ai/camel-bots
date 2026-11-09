-- Refusals and records follow the bucket charged, even if a server changes hands before a call ends.
alter table bot_credit_out add column bucket text;
update bot_credit_out set bucket = 'bot:' || bot;
alter table bot_credit_out alter column bucket set not null;
alter table bot_credit_out drop constraint bot_credit_out_pkey;
alter table bot_credit_out add primary key (bot, bucket);

alter table bot_ai_spend add column guest_usd numeric not null default 0;
alter table bot_agent_turns add column credit_bucket text;
alter table voice_session_spend add column credit_bucket text;
alter table voice_calls add column credit_bucket text;
alter table voice_sessions_ended add column credit_bucket text;
