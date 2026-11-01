# Do the base templates earn their keep?

The base templates are 14 code modules the builder copies into a bot's draft (`use_template`). The handover that built
them asks the question this page answers: **do bots built from a template do better than bots built without one?**

Read it with `scripts/ops.ts templates` (or `/ops/templates`), which reads only counts: `bot_template_files` says which
bots hold copies, and `app_guilds`, `bot_events` and `template_updates` say what became of them.

| Figure | What it says |
|---|---|
| bots holding copies, by day and version | whether templates are being used at all, and whether fixes reach bots |
| bots in a server, servers, members | whether anyone but the owner is there: a bot alone in its owner's server has not earned anything |
| events and failures (7 days) | whether template bots break more or less than other bots |
| `template_updates` by mode and status | how often an owner asked for a change, and what an automatic fix would do |

Compare the two cohorts (bots with copies, every other app), never the template bots alone: a bot built yesterday is in no
servers yet whatever its code, and the cohorts differ in age.

## What it cannot say

- **Whether the code is any good.** These are outcomes, not reviews. A template bot with no servers may be a bot nobody
  wanted, or a bot whose owner never added it.
- **Whether the builder used the template for the owner's ask.** That is in the conversation (`scripts/builder-prompts.ts`
  reads openings only), not here.
- **Nothing about people's messages.** No text is read or kept.

Reading bots' conversations to judge templates by hand is [builder-prompts.md](builder-prompts.md).
