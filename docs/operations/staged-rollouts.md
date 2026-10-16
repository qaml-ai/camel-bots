# Rolling out risky changes

On 2026-10-15 `END_USER_CREDITS=on` (#254, #256) made every bot agent turn fail, live and in previews, for about two
hours. `ctx.ai` and camel-builder kept working. camelRun's request records said `outcome.error`, the bots said "The
agent could not run this turn", and the cause was camelRun's (qaml-ai/run#167: a queued run's start checked the
agent's bucket, `default`, not the run's). Nothing alerted us: users reported it. Four things now catch the next one
in minutes, or before it merges:

1. **The post-deploy smoke** after every deploy and every settings roll: one real agent turn and one `ctx.ai` call of
   the team's smoke bot (`SMOKE_BOT`), gating `infra/ecs-deploy.sh` ([README.md](README.md), "Deploys"; src/ops/smoke.ts).
2. **Platform-wide checks** in the watcher, emailed as they open: `smoke`, `agent_turns`, `ai_calls_failing`,
   `bots_failing_wide` and camel-builder's `builder_turns:wide` (observability.md, "Checks").
3. **Staged flags**: a risky flag goes to the team's accounts first ([below](#staged-flags)).
4. **The camelRun job** in CI runs a node with `END_USER_CREDITS=on` against camelRun's real server, staged too
   (docs/ci.md).

### The smoke bot (once, an operator)

The smoke needs a released team bot with an agent. In camel-builder, with a team account (one on `OPS_MCP_USERS`): "A
bot named camel-smoke with one agent, smoke, whose instructions are: answer in one word. No commands, no message
handler." Publish it; it needs no server. Copy its id (`b…`, its page or `scripts/ops.ts bot camel-smoke`), set
`SMOKE_BOT = "<its id>"` in `app_env` (prod.tfvars), `infra/apply.sh`, then roll (`infra/ecs-deploy.sh <running
tag>`): the roll's own smoke is the first run. Its cost comes out of the bot's day (`AI_DAILY_USD`); a run is far below
a cent. Being the team's, it runs covered by any staged flag set to `team`.

## Staged flags

A flag that changes how every bot's or person's work runs goes to a few owners first. Its `<FLAG>_OWNERS` setting lists
who (user ids, comma separated; `team` stands for `OPS_MCP_USERS`); unset, it is everyone's. The helper is
`OwnerAllowlist` (src/app/staged.ts): `parse` it in src/app/main.ts, and ask `covers(owner)` wherever the flag decides.
A malformed list stops the node at its start, so a typo never turns a flag on for nobody or everyone.

### `END_USER_CREDITS_OWNERS`

With `END_USER_CREDITS=on` and `END_USER_CREDITS_OWNERS` set, only those owners' bots, previews and camel-builder name
their end user and bucket to camelRun; everyone else's budgets stay camel-bots' own, as with credits off.

camelRun meters by tenant, and every agent acts for its owner (its subject), so everyone's agents are still metered by
camelRun. An agent no bucket was set for spends from `default`, which is `"*"` ($0) once credits are on for everyone.
While staged the tenant gives `default` $1,000 a day (`STAGED_DEFAULT_USD`), so the agents of owners not covered aren't
refused (camel-bots' own per-turn and daily limits still bound them), and each covered owner has their own `default` of
$0. Covered owners' work sees exactly what everyone's will. The #167 bug, for one, would have failed only their turns.

What staging can't protect: a fault in camelRun's metering itself (holds on every metered run) reaches everyone's
agents, covered or not. The smoke and `agent_turns` are what catch that.

### The rollout runbook

1. **Merge** the code with the flag off. CI's camelRun job runs it against camelRun's real server.
2. **Team first**: in `app_env` (prod.tfvars) set the flag on and `<FLAG>_OWNERS = "team"`, `infra/apply.sh`, then
   `infra/ecs-deploy.sh <running tag>`. Its smoke must pass. The smoke bot is the team's, so it runs covered.
3. **Use it** for real on team accounts: a bot's agent turn in a server, `ctx.ai`, camel-builder (a message, a
   preview, a drawing). For credits: `scripts/ops.ts budget <your id>` shows camelRun's counts.
4. **Watch 30 minutes**: `scripts/ops.ts findings` (no `agent_turns`, `ai_calls_failing`, `bots_failing_wide`,
   `smoke`), `scripts/ops.ts errors --since 1h`, and the logs' `agent_turn_ended` with `phase: "error"`.
5. **Everyone**: remove `<FLAG>_OWNERS`, apply, roll. Its smoke must pass. Watch another 30 minutes.
6. **Roll back** at any step: the flag's rollback value (`END_USER_CREDITS = "off"`), apply, roll. For a staged
   flag, setting `<FLAG>_OWNERS` back to `team` also takes it off everyone else at the next roll.
