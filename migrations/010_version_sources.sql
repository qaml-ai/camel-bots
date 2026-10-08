-- What each release was built from, so a version can be read, downloaded and rolled back to (src/app/versions.ts):
--   bot_version_files: a version's sources as the bot's saved code was when it was released (notes included); none for
--     versions released before this, or without sources.
--   bot_versions.released_by: the user whose release (or rollback) made it; null for versions released another way.
--   bot_versions.rolled_back_from: the version a rollback copied into this one.

create table bot_version_files (
  bot text not null,
  version integer not null,
  path text not null,
  content text not null,
  primary key (bot, version, path),
  foreign key (bot, version) references bot_versions (bot, version) on delete cascade
);
alter table bot_versions add column released_by text, add column rolled_back_from integer;
