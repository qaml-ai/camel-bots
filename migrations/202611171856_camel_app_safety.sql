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

-- Keep the app at the time of the action, even when a bot moves later.
alter table discord_actions add column camel_limited boolean not null default false;
update discord_actions a set camel_limited = true from discord_bots d join app_bots b using (bot)
where a.bot = d.bot and a.at > now() - interval '1 day'
  and (a.action in ('kick', 'ban') or (a.action = 'dm' and a.target <> b.owner))
  and coalesce((select case when c.kind = 'app_removed' then c.detail->>'app' else c.detail->'app'->>'from' end
    from bot_changes c where c.bot = a.bot and c.at > a.at and c.kind in ('app_moved','app_removed') and c.detail ? 'app'
    order by c.at, c.id limit 1), d.app, 'camel') = 'camel';
create index discord_actions_camel_at on discord_actions (action, at) where camel_limited;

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

alter table app_bots add column team_block_reason text, add column team_block_by text,
  add column team_block_at timestamptz, add column paused_before_block boolean,
  add check (team_block_reason is null or paused);
