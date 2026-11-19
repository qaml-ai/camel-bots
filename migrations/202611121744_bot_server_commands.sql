-- One durable job per app and server. Empty app_id means Camel's shared app. Keep cleanup jobs after bindings go.
create sequence server_command_sync_claim;
create table server_command_syncs (
  app_id text not null,
  guild_id text not null,
  revision integer not null,
  due_at timestamptz,
  attempts integer not null default 0,
  claim bigint,
  error text,
  primary key (app_id, guild_id)
);
create index server_command_syncs_due on server_command_syncs (due_at) where due_at is not null;
