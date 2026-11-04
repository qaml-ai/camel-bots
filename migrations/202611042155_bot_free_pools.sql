-- A bot has one daily free pool even when its payer changes. Runtime usage stays
-- on the account that incurred it; these rows carry the remaining entitlement.
create table bot_free_pools (
  bot text primary key references app_bots(bot) on delete cascade,
  day date not null,
  bot_allowance bigint not null check (bot_allowance >= 0),
  decide_allowance bigint not null check (decide_allowance >= 0),
  subject text not null,
  dirty boolean not null default true
);
create table bot_free_pool_subjects (
  bot text not null references bot_free_pools(bot) on delete cascade,
  subject text not null,
  primary key (bot, subject)
);
