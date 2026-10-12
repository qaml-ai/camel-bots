-- Every bot's agents on one model, ours to change (BOT_MODEL; src/app/agents.ts, BotAgents.followModel):
--   bot_agent_definitions.model: the model a release's definition was made with: BOT_MODEL, or '' for camelRun's
--     default. One that differs from today's (null: made before this) is made again at the bot's next send, and
--     applied to its live agents.

alter table bot_agent_definitions add column model text;
