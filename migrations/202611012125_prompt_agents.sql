-- Which camel-builder conversations the category graph has read the opening of (src/ops/prompt-categories.ts): one row
-- per builder agent, how far into its history the job has read, and whether the person's opening message was kept.
--
--   cursor: the next `after` for GET /v1/agents/:id/history (camelRun's forward page, qaml-ai/run#594): the job reads
--     forward from it and stores it again, so no page is read twice.
--   found: the opening was stored (prompt_categorized ref `builder:<agent>:<index>`). A conversation whose own opening
--     is not in the first pages (a resumed chat whose earlier history is gone) is read up to `pages` pages, then left.
--   pages: pages read so far, so such a conversation is given up on instead of read forever.
--   read_at: when it was last read, so the longest-ago is next.
--
-- What the opening is: the first user message that is the person's own, skipping the notices camelRun writes into the
-- conversation. Nothing later in the conversation is read, and no reply is kept. This is the scheduled read of builder
-- conversations that docs/operations/data-handling.md, "Who can read it", describes: the node, its confidence and when
-- are kept, never the text.

create table prompt_agents (
  agent text primary key,
  cursor integer not null default 0,
  found boolean not null default false,
  pages integer not null default 0,
  read_at timestamptz
);
create index prompt_agents_due on prompt_agents (read_at nulls first) where not found;
