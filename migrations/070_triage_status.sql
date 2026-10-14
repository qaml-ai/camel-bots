-- Triage: what a look at the code found (src/ops/triage.ts set_status, draft_requester_note;
-- docs/operations/triage-agent.md, "Reading the code"). The agent may be given read-only access to our repositories;
-- what it concludes about a theme or a problem is kept on its issue's record:
--   status: by-design, shipped, bug or unknown; status_pr: for shipped, the merged pull request's number;
--     status_paths: the file paths that show it (paths only, never what a file says); status_note: one sentence.
--   requester_note: a note the agent drafted for the people who asked for a feature theme ("this is live now"), for the
--     team to read and send themselves or not: never sent by anything here, never put in GitHub.
--   triage_writes gains the actions `status` and `note` (and `alarm`, which migration 069 of the alarms change adds
--     too: named here so the two apply in either order).
-- 069 is left for that change (#160), which was open when this was written.
alter table triage_issues
  add column status text check (status in ('by-design', 'shipped', 'bug', 'unknown')),
  add column status_pr integer, add column status_paths jsonb, add column status_note text, add column status_at timestamptz,
  add column requester_note text, add column requester_note_at timestamptz;
alter table triage_writes drop constraint triage_writes_action_check;
alter table triage_writes add constraint triage_writes_action_check check (action in ('open', 'reopen', 'update', 'comment', 'label', 'close', 'digest', 'prompt', 'draft', 'alarm', 'status', 'note'));
