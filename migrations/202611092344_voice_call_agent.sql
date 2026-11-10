-- Only the agent assigned to a voice call may inherit that call's server for tool events.
-- Existing calls have no trusted agent association; they acquire one on their next new call.
alter table voice_calls add column agent_id text;
create index voice_calls_agent on voice_calls (bot, agent_id) where agent_id is not null;
