-- What each bot event did, and where (src/app/dispatcher.ts `record`):
--   bot_events.acted: whether its handler did something people see in Discord (src/discord/host.ts `acted`): posted,
--     edited, deleted or reacted, made or changed a thread, channel or role, moderated, or started an agent turn, whose
--     answer comes later. The team's usage figures count a message, reaction, member join or schedule only when it did
--     (src/ops/queries.ts USAGE_SQL); commands and buttons always count. Null: recorded before this was, in no figure.
--   bot_events.guild: the server it came from (the event's own), so a server's figures never go through its channels.
--     Null for DMs, schedules, and agent turns and tool calls started from neither.
alter table bot_events add column acted boolean, add column guild text;
