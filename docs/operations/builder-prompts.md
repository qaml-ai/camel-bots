# Builder prompts: what people ask for, in their words

For judging the starting templates, and for the ops category graph. Two scripts, both run by an operator by hand: they
read people's conversations, so they are not server jobs and they are not scheduled.

The graph's job reads the same opening, one conversation at a time and keeping only its node
([observability.md](observability.md), "What people ask for"); these two scripts are for reading them by hand.

- **`scripts/builder-prompts.ts`** writes each person's **first message to camel-builder**: the words they opened with.
  It lists the tenant's agents (`GET /v1/agents`), keeps camel-builder's, and reads each one's opening with
  `GET /v1/agents/:id/history?after=0&limit=20` (camelRun's forward page, qaml-ai/run#594), skipping the notices
  camelRun posts into a conversation (`<sdk-changed>`, `<preview-news>`). One JSON line a person: the agent, when,
  whether the page held the conversation's start, and the prompt. No owner id, no name, no reply.
- **`scripts/builder-prompt-analysis.ts`** asks the decision model (`typesafe/jev-1.14` through camelRun's
  `/v1/decisions`, `dataCollection: "deny"`) three things about each prompt: its node in the ops category graph, whether
  one of our starting ideas already covers it (the chips' own prompts, read from `web/src/lib/start-screens.ts`), and
  how much detail the person gave. It writes one JSON line per prompt and prints the counts, plus the prompts no starting
  idea covers — the candidates for a new template.

```sh
CAMELRUN_API_KEY=… scripts/builder-prompts.ts --out prompts.jsonl            # every builder, one read at a time
CAMELRUN_API_KEY=… scripts/builder-prompts.ts --from-file prompts.jsonl --stats
CAMELRUN_API_KEY=… scripts/builder-prompt-analysis.ts --in prompts.jsonl --show 30
```

The key is the tenant's (`CAMELRUN_API_KEY`); the scripts never print it, and neither prints a prompt unless
`--show`/`--stats` was asked for.

**It is slow on purpose.** Each conversation is a history page camelRun serves from its database, so the export reads one
at a time, 400 ms apart (`--delay-ms`). At four at once, 1,740 conversations took production's agent-history reads into
the red (2026-11-01): `--concurrency` goes to 8, and only with the database's load in view. The steady state does not need
this script: the graph's job reads the same openings at 50 every 15 minutes, through `prompt_agents`' cursor. The export resumes: an agent already in the file is not read again. `--since 30d`
keeps only openings from the window; `--limit` stops after that many.

## What this reads, and what it keeps

The opening prompt is **the person's conversation with camel-builder**, and some of those conversations started as a
Discord DM to camelBot (`builder_daily.source = 'dm'`): those words are Discord message content
([data-handling.md](data-handling.md), "Who can read it"). So:

- the founder's decision of 2026-11-01 covers it: the team may read builder conversations to judge what people build and
  what to offer them, and reading them is recorded;
- the export is an operator's file, mode 0600, kept on their machine, deleted when the analysis is done: it is never
  committed, uploaded or shared, and it is not a table;
- the decision model is zero data retention, and camelRun logs neither the states nor the answers;
- nothing else reads builder conversations: the category graph's job reads `/new?prompt=` link ideas only
  ([observability.md](observability.md), "What people ask for"), and the profiler never reads either.

If this becomes a recurring read (a job, a dashboard), it needs its own row in `data-handling.md` and its own retention —
a one-off export is not that.

## Reading the analysis

- **Covered** (`covered >= 0.5`): a starting idea already offers it. High overall means the chips are doing their job;
  low in one node means a missing chip.
- **Detail** (0 to 3): how much the person said. A node with low detail and low coverage is where a chip would help most
  (people do not know what to ask for), while high detail and low coverage is where the product, not the copy, is
  missing.
- **`other`**, or `covered < 0.3`, is the template backlog: take the longest ones first (they are the ones people cared
  enough to spell out), and write a chip whose prompt is close to their words.
