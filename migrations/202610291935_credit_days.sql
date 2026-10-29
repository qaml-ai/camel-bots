-- Paid credits as camelRun keeps them, copied by the watcher for the ops tool `money` (src/ops/money.ts): what each
-- person spent from their balance each UTC day, and what everyone holds. camelRun has both (end users' days and
-- balances); our purchase records (134_paid_credits.sql) don't, since paid spend is camelRun's own. Amounts are in
-- camelRun's units: charged micro-USD (a credit is 10,000), with the markup.

-- Each person's balance as camelRun's list of end users last said it, for those with one other than zero, or who had
-- one: below zero is owed (a refund of credits already spent). `days_read_at`: when their days were last read into
-- credit_days, and `days_balance` the balance then. A balance that moved since is read again; one that didn't spent
-- nothing paid.
create table credit_holders (
  owner text primary key,
  balance bigint not null,
  read_at timestamptz not null default now(),
  days_read_at timestamptz,
  days_balance bigint
);

-- A person's UTC day of paid spend (camelRun's `days`): what their balance paid (`paid_charged`, with the markup), and
-- of it camel-builder's bucket (`builder_charged`; the rest is their bots'). Read again while the day lasts.
create table credit_days (
  owner text not null,
  day date not null,
  paid_charged bigint not null default 0,
  builder_charged bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (owner, day)
);
create index credit_days_day on credit_days (day);

-- Everyone's balances summed, a row per UTC day (the day's last read): credits held and not spent yet (`held`, by
-- `holders` people) and owed (`owed`, a positive amount, by `owing` people). The team's accounts (their test purchases'
-- credits) are left out.
create table credit_balance_days (
  day date primary key,
  held bigint not null,
  holders int not null,
  owed bigint not null,
  owing int not null,
  read_at timestamptz not null default now()
);
