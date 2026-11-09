-- Null guild is the shared (and legacy bot-wide) schedule namespace.
alter table bot_schedules add column guild_key text generated always as (coalesce(guild, '')) stored;
alter table bot_schedules drop constraint bot_schedules_pkey;
alter table bot_schedules add primary key (bot, guild_key, name);
alter table preview_schedules add column guild_key text generated always as (coalesce(guild, '')) stored;
alter table preview_schedules drop constraint preview_schedules_pkey;
alter table preview_schedules add primary key (bot, generation, guild_key, name);

-- A failing schedule pauses only its own server's copy.
alter table bot_schedule_pauses add column guild text;
alter table bot_schedule_pauses add column guild_key text generated always as (coalesce(guild, '')) stored;
alter table bot_schedule_pauses drop constraint bot_schedule_pauses_pkey;
alter table bot_schedule_pauses add primary key (bot, guild_key, name);
