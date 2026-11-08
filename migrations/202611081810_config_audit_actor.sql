-- Who saved settings: the kind of account (camel, or a Discord user acting in Discord) and the rights it used (the
-- bot's owner, or one server's manager). Rows from before are owners' web saves.
alter table bot_config_audit add column actor_kind text not null default 'camel', add column actor_rights text not null default 'owner';
alter table bot_guild_config_audit add column actor_kind text not null default 'camel', add column actor_rights text not null default 'owner';
