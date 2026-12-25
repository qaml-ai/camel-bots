-- A provider may flag self-harm only at completion. Keep just the language code until then.
alter table bot_agent_turns add column crisis_language text;
