-- Phase 3A/3B: CamelFS repositories per bot (HEAD + live) and 1 CamelRun v2 manager agent per bot.
--
--   app_bots.repo_id: the bot's CamelFS repository ID in CamelRun v2 (/v2/repos).
--   bot_versions.commit_sha: the immutable CamelFS commit SHA for each released version.
--   bot_managers.v2_agent: the bot's dedicated CamelRun v2 manager agent ID (agt_*), bound to app_bots.repo_id.
--   manager_briefs.v2_run_id: the native CamelRun v2 run ID (run_*) for matching signed manager tool calls.

alter table app_bots add column if not exists repo_id text;
create index if not exists app_bots_repo_id on app_bots (repo_id) where repo_id is not null;

alter table bot_versions add column if not exists commit_sha text;
create index if not exists bot_versions_commit_sha on bot_versions (bot, commit_sha) where commit_sha is not null;

alter table bot_managers add column if not exists v2_agent text;
create index if not exists bot_managers_v2_agent on bot_managers (v2_agent) where v2_agent is not null;

alter table manager_briefs add column if not exists v2_run_id text;
create index if not exists manager_briefs_v2_run_id on manager_briefs (agent, v2_run_id) where v2_run_id is not null;
