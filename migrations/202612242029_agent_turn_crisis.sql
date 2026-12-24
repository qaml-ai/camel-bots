-- Keep the fallback choice across watcher takeovers without retaining the prompt. Cleared at turn end.
alter table bot_agent_turns add column crisis boolean;
