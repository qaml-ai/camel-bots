-- The server whose other-server budget follows a bot's DM and its replies.
-- Null retains the owner's budget for existing messages and owner-server conversations.
-- No new index: the reads are by (channel, bot) in one DM channel, which the primary key's channel prefix covers,
-- and an index built inside the migration's transaction would block sends on this busy table while it builds.
alter table discord_sent add column origin_guild text;
