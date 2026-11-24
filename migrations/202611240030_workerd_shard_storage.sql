-- Per-shard storage backend state for workerd BotShardDO cutover (Stage 2.1).
-- Tracks live shards migrated from legacy BotStore (SQLite + Postgres bot_log + S3 snapshots)
-- to workerd BotShardDO, and guild child shards created natively on workerd.
create table if not exists bot_shard_storage (
  shard_id text primary key,
  storage_backend text not null default 'legacy'
    check (storage_backend in ('legacy', 'migrating', 'workerd')),
  migrated_at timestamptz,
  schema_sha256 text,
  row_count bigint,
  byte_size bigint,
  last_error text,
  updated_at timestamptz not null default now()
);

create index if not exists bot_shard_storage_backend_idx
  on bot_shard_storage (storage_backend);

create index if not exists bot_shard_storage_prefix_idx
  on bot_shard_storage (shard_id text_pattern_ops);
