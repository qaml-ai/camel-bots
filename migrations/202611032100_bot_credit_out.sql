-- Bots camelRun refused for credit (src/app/credits.ts): nothing left of the bot's free amount and none of its owner's
-- credits, on that UTC day. Until the day ends or the owner's credit changes (credit_resumed), the bot's AI calls are
-- refused here, with the same words, without asking camelRun again.
create table bot_credit_out (
  bot text primary key,
  subject text not null,
  day date not null,
  at timestamptz not null default now()
);
create index bot_credit_out_subject on bot_credit_out (subject);

-- When a person's credit last changed (a grant, an adjustment, their allowances): a refusal of a call that began before
-- then marks no bot, as camelRun may have answered it from the credit as it was.
create table credit_resumed (
  subject text primary key,
  at timestamptz not null
);
