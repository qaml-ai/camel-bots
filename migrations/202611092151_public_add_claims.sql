-- A callback may wait for a channel without making an other-server row. Consume its grant with the binding;
-- a used pick page cannot add the bot again after it leaves. Expired grants are pruned at the next callback.
create table bot_public_adds (
  code text not null references bot_public_links (code) on update cascade on delete cascade,
  guild text not null,
  expires bigint not null,
  permissions bigint not null default 0,
  capabilities text[] not null default '{}',
  added_by text,
  added_by_name text,
  primary key (code, guild, expires)
);
create index bot_public_adds_guild on bot_public_adds (guild);
