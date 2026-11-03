-- The app's language picker is an explicit preference, independent of the language Discord reports for their account.
-- No default: existing and new accounts without a selection keep using the Discord locale for camel-builder.
set local lock_timeout = '5s';

alter table users add column preferred_locale text
  check (preferred_locale in ('en', 'es', 'pt-BR', 'fr', 'de', 'ja', 'hi'));
