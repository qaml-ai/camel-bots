# Camel Bots

A Discord bot product with a camelRun chat builder, editable source, contract tests, immutable releases and per-bot SQLite state. The active deployment backend is a separate trusted Linux gVisor runner suitable for AWS. This remains a single-owner preview.

## Local preview

Requires Node 22.21+ and the installed lockfile dependencies.

```sh
npm ci --ignore-scripts
npm run check
BUILDER_MODE=fixture HOSTING_MODE=mock npm start
```

Open http://127.0.0.1:4310 and leave the local password blank. Create a bot, chat, edit, simulate, test, publish a simulated release, stop, or redeploy an older version. The UI labels fixture generation and simulated hosting; no cloud resources or Discord delivery occur. Projects persist in `.data/control.sqlite`.

For authorized real camelRun building, load the existing private server env file with `node --env-file=.env.local --import tsx server/index.ts`. Credentials stay on the server. Installed SDK version is 0.15.0. A real bounded build succeeded in the earlier private test; see [historical evidence](docs/evidence/live-test-20261006.json).

## Product runtime

The web app preserves chat, source editing, rehearsal, tests, source hash verification, immutable releases, stop, logs and rollback. `server/hosting.ts` communicates with the trusted runner through a restricted Unix socket. The web user has no Docker group, Docker socket, gateway token or runner data access. `server/service.ts` keeps ownership, operation idempotency, budgets and a persisted uncertain-release guard. The owner can reconcile a lost deployment response against the runner's authoritative registry before retrying.

`runner/service.ts` owns the Discord gateway and broker. Operator allowances pin owner, bot UUID, guild, channel routes and expiry. One shared Discord identity routes mentions by exclusive channel assignment. Bot IDs and message content never grant authority. Each event launches a fresh gVisor container; no tenant stays awake between events. Only the trusted gateway can turn accepted reply proposals into Discord sends.

Generated `handle(event, state)` JavaScript runs in a fresh QuickJS context inside that container. The sandbox receives source, one event and its own state via bounded stdin. It receives no host mounts, persistence paths, credentials or network. Trusted SQLite commits state, duplicate receipt and outbox together. Replies can target only the accepted event channel. No Node APIs, imports, arbitrary packages, schedules or long-lived handler globals are supported.

## Bounds and persistence

10 bots/owner, 30 versions/bot, 4 builds/day, requested model cap $0.25/run and $1/day, 4 control operations, 32 KiB HTTP bodies, 24 KiB source bundles, 16 KiB bot source. Each event: QuickJS 16 MiB memory, 256 KiB stack, 150 ms interrupt deadline; outer gVisor 128 MiB container memory, no swap, 0.5 CPU, 64 processes and 5 seconds wall time including startup. Four admitted bot queues, 32 operations/queue. State 8 KiB, output 12 KiB, at most two 1,900-character replies. Per-bot SQLite: 8 MiB page cap, 10,000 receipts, 200 static/redacted logs.

Source rollback keeps current state, schema 1 only. Duplicate events commit once; conflicting event IDs reject. Uncertain sends are retained and never automatically resent. There is no exactly-once external delivery claim. Runner restart restores active versions and state. Expired allowances reject events and delivery; expiry does not itself delete disks. Host teardown and retention require the separate [AWS approval bundle](docs/aws-preview-approval.md).

## Availability

Mac checks cover product logic, QuickJS bounds, real Unix socket integration, lifecycle and persistence. They do not establish gVisor kernel isolation. `deploy/linux-gvisor.sh` requires native Linux/cgroup v2 and verified runsc systrap, builds the fixed worker image and reruns product plus physical isolation/OOM checks. It has no runc or subprocess fallback. Fresh integrated Linux validation and new AWS hosting are pending approval.

The previous prototype passed 12 Linux tests, but those results are not evidence for this integration. Historical Fly code/tests and the completed teardown record are retained for review; FLY_* environment variables no longer select an active backend. Previous Fly image versions remain history; publishing on gVisor creates a version pinned to the new image, even when source is unchanged.

See [Linux deployment](docs/deployment.md), [security boundaries](docs/security.md), and [local verification](docs/evidence/gvisor-integration.json). No new AWS resources, DNS, IAM, credentials or live Discord actions have been created during this integration.
