# Discord gateway operations and legacy Node leases

Production runs both the shared Discord shards (`shared-shard-0..N-1`) and own-app buckets (`app-bucket-0..63`) in the unified `GatewayWorkflow` + Hibernating `GatewayControlDO` architecture.
Use the ops MCP's `errors` tool, `scripts/ops.ts apps` and Workers Logs for `camel-bots-worker`. The authenticated HTTP endpoint
`GET /ops/gateways` reports Durable Object gateway status. Deploy and roll back through the Worker procedures in the
[operations runbook](README.md#deploys). After a release that changes a gateway, check that a team bot receives and
responds to a real Discord message. The Deploy workflow checks HTTP and database health.

## Node lease design

In the former ECS setup, with `DISCORD_SHARDS=leased`, every task of the `camel-bots-gateway` service ran a
share of the Discord gateway connections: the shared camel app's shards and the own apps' connections. When a task
drains (a deploy, a scale-in) or dies, the others take its share over. Code: `src/discord/gateway-leases.ts`, its use in
`src/app/node.ts` (shared shards) and `src/discord/app-gateways.ts` (own apps). Tables: `migrations/092_gateway_leases.sql`.

Before this, one task held every connection (`DISCORD_SHARDS=all`), and `gateway_count` could only be 0 or 1.

## How it works

- **Units.** One unit per connection: `shared:<shard>/<total>` for each shard of the camel app (total: Discord's
  recommended count when the task started), and `app:<application id>` for each ready own app that serves a bot.
- **Leases.** A unit runs on the task whose session holds its `gateway_leases` row. A lease is live while that session's
  heartbeat in `nodes` is (the same heartbeat as bot ownership: renewed every 3 s, 30 s TTL). There is no separate
  renewal.
- **Members.** Each leased task is a row in `gateway_members`. Each unit prefers one member: the highest rendezvous hash
  of the unit and the member's name. A task joining takes only its share (about 1/n). A task leaving gives away only
  its own units.
- **Every 2 s**, each task plans its leases:
  - It takes free units that prefer it, plus units that have been free for 15 s with nobody taking them.
  - It gives away units that now prefer another live member, at most 25 per plan. For each one: close it resumably
    (4000), save its session in `discord_gateway_sessions`, then delete the lease. The preferred task takes the lease at
    its next plan and RESUMEs, so Discord replays what it sent in between.
  - A unit it runs whose lease another session holds is "lost". This only happens when this task's heartbeat lapsed. The
    task closes that unit and saves nothing.
- **Drain** (SIGTERM): leave `gateway_members`, hand every connection off with its session saved, release every lease.
  Within about 2 s the other tasks take the units and resume them. Nothing sent in between is lost, only late by the
  handoff (a few seconds). Each lease goes as soon as its session is saved: the messages the task is still handling
  (routing, a bot's run) finish there afterwards. Until 2026-11-10 the leases waited for them, so one own app's bot
  running a backlog kept every connection of its task closed, the shared shard's too: 32 s on that day's second
  deploy, and messages up to 33 s late. A plan that runs after the leave (a tick or reconcile already under way) keeps
  what the task holds and takes nothing. Until 2026-11-11 it came back empty, which reads as lost: on about 1 drain in
  40 the own apps' reconcile closed every app of the task for good (`app_gateway_lost`, 218 to 495 at once), and their
  next holders identified afresh, missing what was sent in between.
- **Crash**: the dead task's units are taken once its heartbeat expires (30 s). They identify afresh, so whatever Discord
  sent on them during those 30 s is lost. This is no worse than one gateway task, whose replacement took a minute or more.
- **Overlap is safe.** Two sessions on one unit can happen: in a deploy from static shards to leased ones, or across a
  change of Discord's recommended shard count. Every event is still run once, because the inbox's key
  (`event_inbox`) is the dedup.

The nodes service stays `DISCORD_SHARDS=none`. Gateway tasks whose bots send little take little of the shared app's
REST limit: each node's part follows the rates the nodes publish (src/discord/rest.ts `globalAllowance`).

## Node logs and diagnostics

| Log line | Meaning |
|---|---|
| `gateway_taken` / `app_gateway_resuming` + `_resumed` | A task took a unit and resumed the saved session (the normal move) |
| `gateway_given` / `app_gateway_given` | A task handed a unit to the member it prefers |
| `gateway_lost` / `app_gateway_lost` | A task found its unit held by another session (its heartbeat lapsed: look for `self_fence`). On a draining task before 2026-11-11, the leave race above |
| `gateway_take_failed` | Connecting a taken shard failed; it is retried next plan under the same lease |
| `gateway_lease_failed` | A plan failed (Postgres); the task keeps what it runs and tries again in 2 s |

Who holds what:

```sql
select l.unit, l.node, l.taken_at, n.expires_at > now() as live
from gateway_leases l left join nodes n on n.node = l.node and n.session = l.session order by l.node, l.unit;
```

The ECS deploy check (src/ops/deploy-check.ts) reported how late gateway messages were during the rollout and
failed the deploy if any was lost or reached the inbox more than 15 s late. In the Node runtime, a
drain's `drain_phase` line with `"phase":"gateways_released"` says when its last lease went (`ms` after SIGTERM):
under a second or two.

The watcher's `gateway_missing` also fires when leased members are live but no shared shard is held under a live
heartbeat.
