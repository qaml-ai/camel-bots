-- Record CamelFS repository HEAD commit SHAs before and after each manager brief
-- so reset_draft(target: "pre_brief") can restore HEAD to the exact pre-brief state.
alter table manager_briefs add column if not exists base_commit text;
alter table manager_briefs add column if not exists end_commit text;
create index if not exists manager_briefs_bot_base_commit on manager_briefs (bot, created_at desc, id desc) where base_commit is not null;
