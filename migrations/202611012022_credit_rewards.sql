-- A reward survives its bot. Person subjects are owner-scoped hashes, never Discord member ids.
create table credit_rewards (
  key text primary key,
  user_id text not null references users(id) on delete cascade,
  kind text not null,
  subject text not null,
  name text,
  bot text not null,
  credits integer not null check (credits > 0),
  earned_at timestamptz not null,
  month date,
  granted_at timestamptz,
  notified_at timestamptz
);
create index credit_rewards_owner_kind on credit_rewards(user_id, kind, earned_at);
create index credit_rewards_earned on credit_rewards(earned_at);
create index credit_rewards_paid on credit_rewards(granted_at) where granted_at is not null;
create index credit_rewards_unpaid on credit_rewards(earned_at, key) where granted_at is null;
create index credit_rewards_budget on credit_rewards(month) include (credits) where month is not null;
create index credit_rewards_notices on credit_rewards(user_id) where granted_at is not null and notified_at is null;
create table credit_rewards_cursor (
  singleton boolean primary key default true check (singleton),
  event_id bigint not null
);
alter table users add column rewards_blocked_at timestamptz, add column rewards_notified_at timestamptz;
-- Null means we do not know. Old events are not backfilled or rewarded.
alter table bot_events add column user_is_person boolean;
-- The scan asks for the greatest count across apps, by guild (the existing primary key starts with app).
create index app_guilds_guild on app_guilds(guild);
