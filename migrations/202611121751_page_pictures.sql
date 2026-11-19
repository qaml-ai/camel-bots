set local lock_timeout = '5s';
-- No foreign keys: a deleted bot's picture objects and rows must survive for 30 days, then be collected together.
create table page_pictures (
  id text primary key check (id ~ '^pic_[a-z2-7]{26}$'),
  bot_id text not null,
  guild_id text not null,
  preview boolean not null default false,
  uploader text not null,
  bytes integer not null check (bytes > 0 and bytes <= 2097152),
  width integer not null check (width > 0 and width <= 2048),
  height integer not null check (height > 0 and height <= 2048),
  format text not null check (format = 'jpg'),
  sha256 text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  moderation_id text not null,
  moderation_model text not null,
  moderation_sexual numeric not null,
  -- Keep all categories and their coverage for review; only sexual decides the upload policy.
  moderation_result jsonb not null,
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  removed_by text,
  removed_reason text,
  -- The actual departure time, retained when bindings or the bot itself are deleted. Rejoining clears it.
  detached_at timestamptz
);
create index page_pictures_scope on page_pictures (bot_id, guild_id, preview, created_at desc) where removed_at is null;
create index page_pictures_uploader on page_pictures (uploader, created_at);
create index page_pictures_presence_scope on page_pictures (bot_id, guild_id) where not preview;
create index page_pictures_presence_guild on page_pictures (guild_id) where not preview;
create index page_pictures_cleanup on page_pictures (detached_at) where detached_at is not null;

-- The same installation rule as configGuild (src/app/bot-config.ts). Keep the time here, since a deleted binding
-- has no tombstone and an app's updated_at also changes for unrelated gateway updates. No sweep-time approximation.
create function page_pictures_presence(wanted_bot text, wanted_guild text) returns void language sql as $$
  with wanted as (
    select p.id, case when
      exists (select 1 from app_bots o where o.bot = p.bot_id) and exists (
        select 1 from discord_bindings b join discord_bots d on d.bot = b.bot
        left join discord_guilds g on g.guild = b.guild and d.app is null
        left join app_guilds a on a.guild = b.guild and a.app = d.app
        where b.bot = p.bot_id and b.guild = p.guild_id
          and coalesce(case when d.app is null then g.installed else a.installed end, true)
      ) then null else coalesce(p.detached_at, now()) end as detached_at
    from page_pictures p
    where not p.preview and (wanted_bot is null or p.bot_id = wanted_bot)
      and (wanted_guild is null or p.guild_id = wanted_guild)
  )
  update page_pictures p set detached_at = wanted.detached_at from wanted
  where p.id = wanted.id and p.detached_at is distinct from wanted.detached_at;
$$;

create function page_pictures_presence_changed() returns trigger language plpgsql as $$
begin
  if tg_table_name = 'discord_bindings' then
    if tg_op <> 'INSERT' then perform page_pictures_presence(old.bot, old.guild); end if;
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and (old.bot, old.guild) is distinct from (new.bot, new.guild)) then
      perform page_pictures_presence(new.bot, new.guild);
    end if;
  elsif tg_table_name in ('app_bots', 'discord_bots') then
    if tg_op <> 'INSERT' then perform page_pictures_presence(old.bot, null); end if;
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and old.bot is distinct from new.bot) then
      perform page_pictures_presence(new.bot, null);
    end if;
  else
    if tg_op <> 'INSERT' then perform page_pictures_presence(null, old.guild); end if;
    if tg_op = 'INSERT' or (tg_op = 'UPDATE' and old.guild is distinct from new.guild) then
      perform page_pictures_presence(null, new.guild);
    end if;
  end if;
  return null;
end;
$$;

create trigger page_pictures_bindings after insert or delete on discord_bindings
  for each row execute function page_pictures_presence_changed();
create trigger page_pictures_bindings_update after update of bot, guild on discord_bindings
  for each row when ((old.bot, old.guild) is distinct from (new.bot, new.guild))
  execute function page_pictures_presence_changed();
create trigger page_pictures_bots after insert or delete on app_bots
  for each row execute function page_pictures_presence_changed();
create trigger page_pictures_apps after delete on discord_bots
  for each row execute function page_pictures_presence_changed();
create trigger page_pictures_apps_update after update of app on discord_bots
  for each row when (old.app is distinct from new.app) execute function page_pictures_presence_changed();
create trigger page_pictures_shared_guilds after insert or delete on discord_guilds
  for each row execute function page_pictures_presence_changed();
create trigger page_pictures_shared_guilds_update after update of installed on discord_guilds
  for each row when (old.installed is distinct from new.installed) execute function page_pictures_presence_changed();
create trigger page_pictures_own_guilds after insert or delete on app_guilds
  for each row execute function page_pictures_presence_changed();
create trigger page_pictures_own_guilds_update after update of installed on app_guilds
  for each row when (old.installed is distinct from new.installed) execute function page_pictures_presence_changed();
