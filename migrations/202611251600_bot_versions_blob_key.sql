-- Offload bot_versions inline blobs (script, source_map, pages) to S3.
-- Instant metadata-only DDL (no table rewrite, safe during rolling deploy).
alter table bot_versions add column if not exists blob_key text;
alter table bot_versions alter column script drop not null;
