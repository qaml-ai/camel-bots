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
4. **The camelRun job** in CI runs a node against camelRun's real server, end-user credits and all (docs/ci.md).

### The smoke bot

Production's is mochi (`SMOKE_BOT = "b38b998981b759286"` in `app_env`'s default), miguel's voice bot, the team's only
released bot with an agent on 2026-10-28. It was pippy (#272) until pippy was deleted that day: every deploy then
failed its smoke ("This bot declares no agents") though the code was fine, so a SMOKE_BOT that can't be smoked is now
skipped, loudly, rather than failed (the watcher's `smoke_skipped`). Deleting the smoke bot means changing SMOKE_BOT. Its cost comes out of its day (its `bot:<id>` bucket; a run is far below a cent). Being
the team's, it runs covered by any staged flag set to `team`. To replace it: a released team bot (owner on
`OPS_MCP_USERS`) with an agent, its id in `SMOKE_BOT`, changed as below ("Changing a setting"): the roll's own smoke is
the first run.

## Staged flags

A flag that changes how every bot's or person's work runs goes to a few owners first: a `<FLAG>_OWNERS` setting lists
who (user ids, comma separated; `team` stands for `OPS_MCP_USERS`), and the code asks whether an owner is covered
wherever the flag decides. A malformed list should stop the node at its start, so a typo never turns a flag on for
nobody or everyone. End-user credits were rolled out this way (`END_USER_CREDITS_OWNERS`, team first on 2026-10-16
17:44 UTC, everyone at 18:30); the helper they used, `OwnerAllowlist` (src/app/staged.ts), was removed with them
once they were on for everyone, and can be brought back from git history (589d680f) for the next staged flag.

`REFERRALS` uses `off` → `team` → `on`, with `OPS_MCP_USERS` as its team list; see the
[referral rollout](../referrals.md#settings-and-rollout).

### Changing a setting

Settings are `app_env`'s default in infra/terraform/variables.tf, never `app_env` in prod.tfvars (a map there replaces
the whole default; [README.md](README.md), "Changing production settings"). Each change below is:

1. A PR changing the line in `app_env`'s default, merged (the merge deploys code only).
2. `CONFIRM=apply ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' infra/apply.sh`
   (an operator). It rolls the services out with their current image (`infra/ecs-deploy.sh <current image tag>`),
   which waits for the smoke and fails when it fails.

### The rollout runbook

1. **Merge** the code with the flag off. CI's camelRun job runs it against camelRun's real server.
2. **Team first**: change `app_env` to the flag on and `<FLAG>_OWNERS = "team"` (as above: PR, then apply). Its smoke
   must pass. The smoke bot is the team's, so it runs covered.
3. **Use it** for real on team accounts: a bot's agent turn in a server, `ctx.ai`, camel-builder (a message, a
   preview, a drawing).
4. **Watch 30 minutes**: `scripts/ops.ts findings` (no `agent_turns`, `ai_calls_failing`, `bots_failing_wide`,
   `smoke`), `scripts/ops.ts errors --since 1h`, and the logs' `agent_turn_ended` with `phase: "error"`.
5. **Everyone**: remove `<FLAG>_OWNERS` from `app_env` (PR, then apply). Its smoke must pass. Watch another 30 minutes.
6. **Roll back** at any step: the flag's rollback value, by the same PR and apply. For a staged flag, setting
   `<FLAG>_OWNERS` back to `team` also takes it off everyone else at the next roll.

## Rolling back credits

End-user credits have no switch in camel-bots any more: camelRun's end-user credits keep every daily budget
(src/app/credits.ts), and camel-bots keeps none of its own to fall back on. A node refuses to start with
`END_USER_CREDITS` set to anything but `on`, or with `END_USER_CREDITS_OWNERS` set, so a stale rollback can't
silently do nothing. What there is instead:

- **A fault in camelRun's metering** (the #167 kind: turns failing or refused for credit they have): fix it in
  camelRun, or roll camelRun back. camel-bots needs no change.
- **camelRun's kill switch**: the tenant's metering turned off, with the camel-bots tenant's API key (`CAMELRUN_API_KEY`,
  never echoed):

  ```sh
  curl -sS -X PUT https://run.camelai.com/v1/end-user-settings -H "authorization: Bearer $CAMELRUN_API_KEY" \
    -H 'content-type: application/json' -d '{"enabled": false}'
  ```

  camelRun then meters nobody, and refuses nothing for credit. It stays off: a node starting sees an operator's off
  (off, and set before) and leaves it so, bringing only the allowances up to date (`end_user_credits_paused` in its
  logs). While it is off **no daily budget holds**: a bot's agent turn is still bounded by its own limit (a quarter of
  the bot's day but at least $1, or its `maxUsd`), but `ctx.ai`, transcription, images, previews and camel-builder only by the
  tenant's monthly cap (`CAMELRUN_MONTHLY_CAP_USD`, whose 50% and 80% findings the watcher sends). Keep it short.
  Turn it back on with `{"enabled": true}` (a node's start never will).
- **The old code**: reverting this change's PR brings back camel-bots' own budgets and `END_USER_CREDITS=off`, which
  then needs `END_USER_CREDITS = "off"` in `app_env` (PR, apply, roll).
