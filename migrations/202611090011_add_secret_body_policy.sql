-- Keep existing unbound secrets working in every fetch channel on unshared bots.
alter table bot_secrets add column in_body boolean not null default false;
update bot_secrets set in_body = true where hosts is null;
