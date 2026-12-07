# Rolling out risky changes

On 2026-10-15, `END_USER_CREDITS=on` (#254, #256) made every bot agent turn fail, live and in previews, for about
two hours. `ctx.ai` and camel-builder kept working. camelRun's request records said `outcome.error` and bots said
"The agent could not run this turn". A queued run checked the agent's default bucket instead of the run's
(qaml-ai/run#167). Users reported it before the team saw an alert. The response added a real post-deploy bot
smoke, watcher checks for wide failures, team-first flags and a CI integration check against real camelRun.

### Post-deploy smoke checks

The Worker Deploy workflow checks `/healthz?db=1` on both production hosts and the Roblox link redirect. On a
self-hosted Node deployment with `SMOKE_BOT` set, `src/ops/smoke.ts` also runs a real agent turn and `ctx.ai` call
on that bot. On Workers, trigger a real Discord event on a released team bot after changes to bot execution or AI,
verify its response, and exercise an agent turn and `ctx.ai`.

## Staged flags

Use a feature's supported team scope. For example, `REFERRALS` supports `off` → `team` → `on`, with
`OPS_MCP_USERS` as its team list. See the [referral rollout](../referrals.md#settings-and-rollout).
End-user credits used an earlier `<FLAG>_OWNERS` allowlist and went to the team on 2026-10-16 at 17:44 UTC and
to everyone at 18:30 UTC. That helper, `OwnerAllowlist`, was removed after the rollout. Its design is in
git history at `589d680f`.

### Changing a setting

Change the supported production variable in
[`cloudflare-worker/wrangler.jsonc`](../../cloudflare-worker/wrangler.jsonc). The
[Deploy workflow](../../.github/workflows/deploy.yml) releases a tested `main` commit. For secrets, use
the [Worker binding procedure](manual-secrets.md).

### The rollout runbook

1. **Ship the code with the flag off.** Confirm the Deploy workflow for the intended commit and the live Worker
   version in Cloudflare or the ops MCP `health` response.
2. **Deploy with the supported team scope.** Exercise the changed flow on a team account. For bot execution and
   AI, use the smoke checks above. For camel-builder, use the affected flow, such as a message, preview or drawing.
3. **Watch for 30 minutes.** Check ops MCP `findings` and `errors` for new issues, especially `agent_turns`,
   `ai_calls_failing`, `bots_failing_wide` and `builder_turns:wide` for AI changes. Check Workers Logs for
   `agent_turn_ended` with `phase: "error"`.
4. **Deploy to everyone.** Set the feature's global value, repeat the functional checks and watch for another
   30 minutes.
5. **Recover if needed.** Restore the last working flag value through the Deploy workflow. For an immediate
   release rollback, use `wrangler rollback <version-id>` for the affected Worker and repeat the health and
   functional checks. Check compatibility with the deployed schema and bindings before rolling back.
   [Worker deploy and rollback](README.md#deploys)

## Rolling back credits

The Worker uses its Postgres credit ledger (`LocalEndUserCredits` in `src/app/credits.ts`) and caps each camelRun
v2 run with a spend limit. Diagnose credit refusals in the ops MCP and Workers Logs. For a Worker code regression,
use the Worker rollback above. For a camelRun service regression, recover the affected camelRun service. The
October 2026 incident predates the local ledger and used camelRun's old end-user metering path.
