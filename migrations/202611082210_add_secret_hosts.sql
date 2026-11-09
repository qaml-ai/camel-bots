-- NULL preserves existing secrets until their owner binds them.
alter table bot_secrets add column hosts text[];
