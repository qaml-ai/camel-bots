-- What else each bot event did (src/app/dispatcher.ts `record`):
--   bot_events.worked: whether its handler did work people may not see in Discord: changed rows in the bot's own
--     database that were committed (a failed handler's are rolled back, and don't count), made a request through
--     ctx.fetch, called AI (ctx.ai, transcribe, images.generate), or set or cancelled a schedule. Apart from acted: an
--     event can be both, either or neither. The team's usage figures count a message, reaction, member join or schedule
--     that didn't act but worked as quiet use (src/ops/queries.ts USAGE_SQL 'quiet'). Null: recorded before this was.
alter table bot_events add column worked boolean;
