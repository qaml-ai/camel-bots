-- Version labels (#499, src/shared/version-label.ts): a name an owner or camel-builder gives a release ("1.1", "2.0"),
-- shown beside its number. Optional, and unique per bot ignoring case; the number stays the version's identity.

alter table bot_versions add column label text;
create unique index bot_versions_label on bot_versions (bot, lower(label)) where label is not null;
