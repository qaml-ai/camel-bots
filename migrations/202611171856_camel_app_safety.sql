create table bot_choosers (
  bot text not null references discord_bots on delete cascade,
  user_id text not null,
  last_at timestamptz not null,
  primary key (bot, user_id)
);
-- Successful events were sampled. Seed only choices we actually observed.
insert into bot_choosers (bot, user_id, last_at)
select e.bot, e.user_id, max(e.at) from bot_events e join discord_bots d using (bot)
where e.user_chose and e.user_id is not null and d.app is null and e.at > now() - interval '7 days'
group by e.bot, e.user_id;
create index bot_choosers_last_at on bot_choosers (last_at);

create table camel_rule_hits (
  bot text not null references discord_bots on delete cascade,
  rule text not null,
  pending integer not null default 1,
  since timestamptz not null default now(),
  told_at timestamptz,
  primary key (bot, rule)
);

create table app_dm_stops (
  app text primary key,
  code integer not null,
  until timestamptz not null
);

-- Unsent held messages may still need delivery after Discord refused their routing question.
alter table dm_held add column ask_refused boolean not null default false;

alter table dm_held add column retry_at timestamptz;

-- Only DMs explicitly refused by a stopped app are safe to take over on a later notice round.
alter table bot_go_lives add column retry_dm jsonb;
create index bot_go_lives_retry_dm on bot_go_lives (bot) where retry_dm is not null;
alter table first_user_notices add column retry_dm jsonb;
create index first_user_notices_retry_dm on first_user_notices (bot) where retry_dm is not null;
alter table placement_notices add column retry_dm jsonb;
create index placement_notices_retry_dm on placement_notices (bot) where retry_dm is not null;
alter table credit_low_notices add column retry_dm jsonb,
  drop constraint credit_low_notices_result_check,
  add check (result in ('pending', 'sent', 'unreachable', 'failed', 'skipped'));
create index credit_low_notices_retry_dm on credit_low_notices (user_id) where retry_dm is not null;
alter table permission_notices add column retry_dm jsonb;
create index permission_notices_retry_dm on permission_notices (id) where retry_dm is not null;

-- These senders claim earnings and decisions before delivery. Preserve a refused DM for their next round.
create table deferred_credit_dms (
  id bigint generated always as identity primary key,
  program text not null,
  user_id text not null references users(id) on delete cascade,
  content text not null,
  honor_opt_out boolean not null,
  retry_at timestamptz not null
);
create index deferred_credit_dms_due on deferred_credit_dms (program, retry_at);

-- Keep the app at the time of the action, even when a bot moves later.
alter table discord_actions add column camel_limited boolean not null default false;
create index discord_actions_camel_at on discord_actions (action, at) where camel_limited;
