-- Every bot's agents on our current words to them (src/app/agents.ts, BotAgents.followModel), as on BOT_MODEL:
--   bot_agent_definitions.prompt: a fingerprint of the platform's text around the bot's instructions (its preamble and
--     LANGUAGE) the definition was made with. One that differs from today's (null: made before this) is made again at
--     the bot's next send, and applied to its live agents. Expand-only.

alter table bot_agent_definitions add column prompt text;
