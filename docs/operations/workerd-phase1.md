# Self-Hosted `workerd` Phase 1 Rollout

> **Historical (AWS retired Dec 2026).** The ECS workerd fleet described here no longer exists; bot code runs in the
> `camel-bots-workerd` Worker. The `workerd/Dockerfile` image remains for self-hosted runs.

This records the ECS rollout design. Production now deploys BotShardDO with Wrangler through the [Deploy workflow](../../.github/workflows/deploy.yml).

Phase 1 moves untrusted bot JavaScript execution off per-node `v8-exec` subprocesses onto a private `cloudflare/workerd` fleet while keeping `camel-bots`'s Gateway, Voice, Discord REST, Postgres, and Control Plane in front with **zero breaking changes** to non-canary traffic.

`V8Exec` stays intact as the default fallback throughout Phase 1. When `WORKERD_URL` is unset or empty, every Phase 1 code path is off and `camel-bots` behaves identically to before.

## Topology & Security Boundary

```text
Internet / Discord / Web / Agents
              │
              ▼
┌──────────────────────────────────────────────────────────┐
│  camel-bots ECS Services (nodes + gateway)               │
│  • Owns ALL secrets: Discord tokens, CamelRun API keys,  │
│    KMS app-token key, Postgres credentials, BotSecrets   │
│  • Runs Discord Gateway, Voice, Interactions, Web API,   │
│    BotStore (SQLite), Dispatcher, Scheduler, Outbound    │
│  • Routes canary executions via WorkerdExec (WebSocket)  │
└───────────────────────────┬──────────────────────────────┘
                            │ Private VPC only
                            │ WebSocket /v1/exec + HTTP /v1/shards/*
                            │ Header: Authorization: Bearer <WORKERD_AUTH_TOKEN>
                            ▼
┌──────────────────────────────────────────────────────────┐
│  workerd Fleet (private subnets, no public ingress)      │
│  • ZERO Discord, CamelRun, KMS, or Postgres secrets      │
│  • Executes untrusted bot bundles inside V8/QuickJS      │
│  • Calls back to camel-bots host tools over WS RPC       │
│  • Optional Durable Object SQLite persisted to S3 bucket │
└───────────────────────────┬──────────────────────────────┘
                            │ IAM task role (dedicated bucket only)
                            ▼
┌──────────────────────────────────────────────────────────┐
│  Dedicated S3 Bucket (workerd cluster state)             │
└──────────────────────────────────────────────────────────┘
```

Key security invariants:
- The `workerd` fleet **never** receives Discord tokens, `CAMELRUN_API_KEY`, `DATABASE_URL`, `TOKEN_KMS_KEY_ID`, `SESSION_SECRET`, or bot `ctx.secrets` values.
- All host capabilities (`discord_*`, `ai`, `fetch`, `sql`, `secrets`, `agent`, `voice`, etc.) remain mediated by `camel-bots` via `executeCode`'s `ToolBridge` over the authenticated WebSocket RPC wire (`src/runtime/rpc.ts`).
- `WORKERD_AUTH_TOKEN` is stored in AWS Secrets Manager (injected as a container secret on both `camel-bots` and `workerd`), never placed in `app_env` or logged.

## Wire Protocol & Admin Endpoints

- **Execution WebSocket**: `GET <WORKERD_URL>/v1/exec` (`http://` → `ws://`, `https://` → `wss://`)
  - Optional query params (attached via `WorkerdExec.scoped(...)`): `shard=<shardId>`, `nativeSql=1`, `readOnly=1`
  - Auth header: `Authorization: Bearer <WORKERD_AUTH_TOKEN>` (when configured)
  - Frames: JSON-encoded `WireMessage` (`request`/`response`/`event`) identical to `V8Exec`. Closing the WebSocket (`guest.end()`) immediately cancels in-flight execution on `workerd`.
- **Health & Shard Admin HTTP** (`WorkerdClient` in `src/runtime/workerd-exec.ts`; Bearer auth required on `/v1/*`):
  - `GET /health` → `200 { ok: true, runtime: "workerd-quickjs" }`
  - `GET /ready` → `200 { ready: true }`
  - `GET /v1/shards/:shardId` → `200 { shardId, databaseSizeBytes, maxDatabaseSizeBytes, alarmAt }`
  - `POST /v1/shards/:shardId/sql` → `{ statements: [{ sql, params? }], readOnly? }`
  - `DELETE /v1/shards/:shardId` → wipes preview DO (`deleteAll()`) → `200 { ok: true, wiped: true }`

## Environment Variables (`camel-bots` nodes)

All flags default safely to **OFF** when `WORKERD_URL` is unset or empty.

| Variable | Type / Default | Purpose |
| --- | --- | --- |
| `WORKERD_URL` | `string \| unset` | Base URL of the private `workerd` service (e.g. `http://workerd.internal:8787`). Unset or `""` disables all `workerd` routing. |
| `WORKERD_AUTH_TOKEN` | Secret (`string \| unset`) | Shared bearer secret sent in `Authorization: Bearer ...` on `/v1/exec` and `/v1/*`. Inject from AWS Secrets Manager, never `app_env`. |
| `WORKERD_MAX_CONCURRENT` | Integer (`128`) | Max concurrent `workerd` executions per `camel-bots` node; excess calls queue FIFO with `guest.dispatched === false`. |
| `WORKERD_EXEC_LOAD_SCRIPT` | Boolean (`false`) | Route `loadScript` / `bundleBot` manifest & handler inspection (`src/api/bots.ts`, `src/app/dispatcher.ts`) to `workerd`. |
| `WORKERD_EXEC_PREVIEWS` | Boolean (`false`) | Route all test-channel preview runs (`Dispatcher.previewRun`) to `workerd`. |
| `WORKERD_EXEC_BOTS` | CSV bot IDs or `"*"` (empty) | Route live events (and previews) for listed bot IDs to `workerd`; `"*"` routes all live bots. |

Startup verification log (emitted only when `WORKERD_URL` is configured; never logs `authToken` or URL credentials):

```json
{"type":"workerd_exec_configured","url":"http://workerd.internal:8787","loadScript":true,"previews":false,"botsCount":0}
```

## S3 Bucket & Cluster Setup (`workerd` fleet)

When running `workerd` with S3-backed Durable Object storage:
1. Create a **dedicated** private S3 bucket (separate from `camel-bots`'s snapshots and pictures buckets) with:
   - Public access blocked (`block_public_acls`, `block_public_policy`, `ignore_public_acls`, `restrict_public_buckets`).
   - Server-side encryption enabled (SSE-S3 or dedicated KMS key).
   - Versioning enabled with a noncurrent-version expiration lifecycle rule (e.g., 30 days, matching `var.noncurrent_version_days`).
2. Grant the `workerd` task role least-privilege access **only** to that bucket (`s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:ListBucket`) and CloudWatch Logs — no RDS, KMS app-token key, SES, or `camel-bots` Secrets Manager access.
3. Place the `workerd` service in the VPC private subnets behind an internal NLB/ALB or Cloud Map service discovery name, with a security group accepting TCP traffic **only** from `aws_security_group.task` (`camel-bots-task`).
4. Configure target group health checks against `GET /ready` (or `GET /health`).

## Canary Rollout Runbook

The ECS rollout used `app_env` in `infra/terraform/variables.tf`. See [staged rollouts](staged-rollouts.md) for the current Worker procedure.

1. **Stage 0 — Dark ship host code**
   - Merge host-side `WorkerdExec` and canary wiring with `WORKERD_URL` unset.
   - Verify normal deploy smoke (`SMOKE_BOT`) and zero behavior change.
2. **Stage 1 — Bring up `workerd` fleet & verify connectivity (0% traffic)**
   - Deploy `workerd` fleet in private VPC and verify `GET /health` and `GET /ready` from the VPC.
   - Store `WORKERD_AUTH_TOKEN` in Secrets Manager for both `workerd` and `camel-bots`.
   - Set `WORKERD_URL` on `camel-bots` with `WORKERD_EXEC_LOAD_SCRIPT="off"`, `WORKERD_EXEC_PREVIEWS="off"`, and `WORKERD_EXEC_BOTS=""`.
   - Confirm `workerd_exec_configured` appears in CloudWatch logs with `loadScript: false, previews: false, botsCount: 0`.
3. **Stage 2 — `loadScript` validation (`WORKERD_EXEC_LOAD_SCRIPT="on"`)**
   - Enable `WORKERD_EXEC_LOAD_SCRIPT="on"`.
   - Test saving, bundling, checking, and rolling back a team bot.
   - Watch for `BundleError`, timeout, or `Workerd sandbox` errors in logs for 30 minutes.
4. **Stage 3 — Previews (`WORKERD_EXEC_PREVIEWS="on"`)**
   - Enable `WORKERD_EXEC_PREVIEWS="on"`.
   - Exercise message, slash command, button/modal interaction, SQL, `ctx.ai`, and `ctx.fetch` previews in the test channel.
   - Watch `scripts/ops.ts findings` and preview failure rates for 30 minutes.
5. **Stage 4 — Team canary bots**
   - Set `WORKERD_EXEC_BOTS="<smoke-bot-id>,<team-bot-ids>"` (including `SMOKE_BOT` so deploy smoke exercises `workerd`).
   - Verify live Discord events, scheduled alarms, and agent tool calls on team bots.
   - Compare handler wall time, CPU time, and error rate against `V8Exec` baseline over 1–24 hours.
6. **Stage 5 — Progressive live rollout (5% → 50% → 100%)**
   - Expand `WORKERD_EXEC_BOTS` in waves (5% of active bots → 50% → `"*"`), monitoring between each wave:
     - `scripts/ops.ts findings` (no `bots_failing_wide`, `smoke`, or elevated `host` errors)
     - `scripts/ops.ts errors --since 1h`
     - `workerd` CPU/memory utilization, WebSocket error/close counts, and `camel-bots` queue timeouts (`waiting for a sandbox worker`).
   - Tune `WORKERD_MAX_CONCURRENT` and `workerd` task count as live traffic ramps.

## Instant Rollback

Because `V8Exec` remains bundled in every `camel-bots` node and all bot state remains in `BotStore` during Phase 1, rollback is immediate and stateless:

- **Full instant kill switch**: unset `WORKERD_URL` (or set `WORKERD_URL = ""`) in `app_env` and roll the ECS services (`infra/apply.sh`). Every execution (`loadScript`, previews, live events) immediately falls back to local `V8Exec`.
- **Partial rollback**: leave `WORKERD_URL` set and toggle only the failing tier (`WORKERD_EXEC_BOTS = ""`, `WORKERD_EXEC_PREVIEWS = "off"`, or `WORKERD_EXEC_LOAD_SCRIPT = "off"`).
- No database migration, snapshot restore, or Discord gateway reconnect beyond the standard rolling deploy is required.
