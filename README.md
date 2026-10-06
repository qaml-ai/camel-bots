# Camel Bots

A separate Discord bot product on camelRun, with a chat-first builder, persistent projects, bounded simulated-event testing, immutable releases, and a Fly Machines runner. This is an owner-only local MVP, not an audited service or a replacement for camelRun.

## Run locally

Requires Node 22.21+ and npm. From this repo:

```sh
npm ci --ignore-scripts
npm run check
npm run build
BUILDER_MODE=fixture FLY_MODE=mock npm start
```

Open http://127.0.0.1:4310. Leave the local owner password blank. Create Mochi, use the suggested mention counter, run checks, publish a simulated release, stop it, or redeploy an existing version. Fixture chat supports the mention-counter template and quoted reply changes. Everything persists in `.data/control.sqlite`. Stop the preview with Ctrl-C.

**Modes are visible.** Local fixture generation is deterministic; simulated Fly creates no external resources. Neither mode claims a real AI run or live Discord delivery. API generation uses installed `@camelai/run` **0.15.0**, verified against its bundled docs and the current hosted reference, not unconfirmed signup changes on qaml-ai/run main.

For real AI building, after credential approval, put `CAMELAI_API_KEY` privately in `.env.local`, set `BUILDER_MODE=camelrun`, and use:

```sh
node --env-file=.env.local --import tsx server/index.ts
```

Do not put secrets in chat, browser code, generated bot source, command arguments, or Git. SDK use has not been verified with a real hosted run because no server API key is available. The connected documentation connector does not supply the application's key.

## What runs

- React/Vite client: chat, onboarding, source editing, Discord rehearsal, test results, versions, status/logs/stop/redeploy. Desktop and 390px mobile were checked in the in-app browser.
- `server/builder.ts`: durable keyed camelRun agent, server-side project read/write/test tools, bounded runs. Runtime history/file tools are enabled; authoritative persistent source is published through the project tool. Tool closures expire after the run. The browser does not hold camelRun credentials.
- `server/service.ts`: reusable authenticated orchestration. A later Discord frontend must resolve its own owner/server authorization before calling it; a DM identity does not authorize arbitrary guilds.
- `server/store.ts`: SQLite projects, sessions, operation receipts and daily allowance. One control-plane process; horizontal replicas are unsupported.
- `server/sandbox.ts`: fresh QuickJS WASM context per event. Generated JavaScript defines `handle(event,state)` and returns validated state/replies. It has no host imports, filesystem, network, environment or dependency installation.
- `runner/`: real Discord gateway + sandbox broker + SQLite on `/data/bot.sqlite`. One guild allowed by trusted configuration. Outbound replies only target the inbound event channel. Allowed mentions are disabled. Duplicate receipts, scoped transactional state/outbox, bounded queue, clean shutdown and release deadline.
- `server/fly.ts`: mocked lifecycle and approval-gated real Machines API adapter. Live requires existing approved per-bot app/private network/encrypted volume/Discord secret, immutable runner image digest, expiry and server token. It verifies exact app/organization identity, network (provider metadata or explicit trusted operator attestation), volume and ownership, creates or updates one Machine, waits for start, stops, and reads sanitized runtime logs. It never auto-provisions paid apps/volumes or credentials.

## Limits and lifecycle

10 bots per owner, 30 immutable versions per bot, 200 conversation messages per bot, 4 builds per UTC day, max $0.25 requested model budget/run ($1 daily requested budget), 12 model responses/90 seconds, 4 active control operations, 100 HTTP requests/minute/IP, 32 KB API bodies, 24 KB source bundle, 16 KB `bot.js`, 150 ms/event, 16 MB QuickJS memory, 256 KB stack, 8 KB state, 12 KB output, 2 replies/event, 1,900 characters/reply. Runner: 32 queued events, 10,000 duplicate receipts, 8 MB SQLite page cap, 200 sanitized log entries. Fly guest: one shared CPU, 256 MB, no public service, no extra process/host capabilities granted.

State schema version 1 only. Rollback/redeploy changes source and retains current SQLite state. No automatic data downgrade/migrations. Test reports are tied to source hashes; changing files invalidates them. Repeat successful operations with the same UUID idempotency key return their stored result. Same source reuses its immutable version. Concurrent operations reject with 409; retry after completion. A failed deployment retains the immutable release. Failed live deployments also retain an uncertainty guard across restarts and require operator reconciliation before retrying; mock failures can be retried. Live versions pin their runner image as well as source.

Delivery is not exactly-once: the outbox marks a send as in progress before Discord delivery, and uncertain sends are not automatically retried. Source stdout is never used as a delivery capability. Discord connection/login, guild authorization and API rate behavior remain unverified live. Discord.js supplies rate-limit handling; uncertain delivery requires operator review.

## Authentication and approvals

Local mode listens only on loopback. Production refuses to start unless `AUTH_MODE=password`, a >=12-character owner password, and `COOKIE_SECURE=true` are present. Use `PUBLIC_ORIGIN` for the exact HTTPS origin. Session cookies are HttpOnly/SameSite=Strict, sessions expire after one day, mutations require same origin + CSRF, and every bot lookup is scoped to the session owner. This is a single-owner password preview, not public signup/OAuth/multitenant account management. Connector choice (BYOB or managed) is deliberately pending; setup collects no token.

Billing is not integrated. Operator-owned deployment bindings are the hosting allowance; no unauthenticated user can provision Machines. Runner shutdown at the approved expiry does not delete data: stopped rootfs/volume storage continues to cost money until approved cleanup. Fly start-state is not application health; live verification must confirm Discord connection in sanitized logs.

See [deployment handoff](docs/deployment.md), [verification evidence](docs/evidence/checks.txt), [desktop screenshot](docs/evidence/desktop.jpg), and [security boundaries](docs/security.md).
