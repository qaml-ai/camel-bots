# Delivery and drain invariants

How `camel-bots` avoids dropping Discord events or applying work twice across Worker deploys, gateway restarts, and self-hosted Node drains.

## Durable event delivery

- **Event inbox (`event_inbox`, `src/app/inbox.ts`)**: gateway events, schedules, and webhooks are recorded durably before bot execution and retried for up to 14 minutes (20 attempts) on transient failure.
- **Per-bot serialization**: each bot processes events one at a time inside its `BotShardDO` (or Node lock) so SQLite writes never race. Interactive commands and button clicks jump ahead of queued background events (`message`, reactions) while keeping FIFO order within each lane.
- **Idempotency**: Discord gateway events deduplicate on event keys; repeating schedules and one-time alarms claim leases before running so restarts cannot silently drop a due run.
- **Discord gateway handoff**: on Cloudflare Workers, `GatewayWorkflow` + `GatewayControlDO` checkpoint gateway sequence/session state so reconnects `RESUME` and replay missed events. On multi-node self-hosted deployments (`DISCORD_SHARDS=leased`), `gateway_leases` hands shards off with saved sessions before releasing leases ([gateway-leases.md](gateway-leases.md)).

## Self-hosted Node drains

On `SIGTERM`/`SIGINT`, `BotsNode.drain()` (`src/app/node.ts`) shuts down in order:

1. Stop taking new work (`/healthz` and `/internal/events` return `503`; schedulers stop; own-app gateways close).
2. Hand off gateway sessions, save session state, and release gateway leases.
3. Release agent-turn and builder-DM leases, wait for in-flight handlers to finish, close the HTTP server, snapshot and release bots, and leave the cluster.

If a Node drain takes longer than 90 seconds, the watcher records a `slow_drain` finding.

## Production Worker verification

On Cloudflare Workers, deploys replace isolates atomically and preserve in-flight Durable Object and Queue state. See [Deploys](README.md#deploys) and [Staged rollouts](staged-rollouts.md) for post-deploy verification and rollback.
