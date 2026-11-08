-- Compiled page trees are immutable alongside the version manifest. NULL predates pages.
alter table bot_versions add column pages jsonb;
