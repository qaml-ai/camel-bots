alter table users add column notify_credits_low boolean not null default false;

-- Keep the ten-minute check across node changes, even when nothing was sent.
create table credit_low_checks (
  user_id text primary key references users(id) on delete cascade,
  checked_at timestamptz not null
);

-- Claim before sending. One attempt a UTC day, after the balance has risen since the last one.
create table credit_low_notices (
  user_id text not null references users(id) on delete cascade,
  day date not null,
  balance bigint not null,
  via text not null check (via = 'dm'),
  result text not null check (result in ('pending', 'sent', 'unreachable', 'failed')),
  detail text,
  at timestamptz not null default now(),
  primary key (user_id, day)
);
