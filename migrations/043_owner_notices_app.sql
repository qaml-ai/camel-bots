-- Owner notices in the web app (src/ops/owner-notices.ts: ownerProblems; docs/operations/owner-notices.md).
--   owner_notices.channel 'app': the web app showed the owner an incident (kind offline, result sent: they know, so it
--   isn't `unreached`), or they dismissed it once it cleared (kind recovered, result sent).

alter table owner_notices drop constraint owner_notices_channel_check;
alter table owner_notices add constraint owner_notices_channel_check check (channel in ('dm', 'email', 'app'));
