# Working in camel-bots (for coding agents)

`camel-bots` turns a description into a running Discord bot: a user tells camel-builder (an agent on [camelRun](https://run.camelai.com)) what they want, it writes and tests the bot's TypeScript, and the bot runs under the shared "camel" app or a bring-your-own Discord app.

Production runs on Cloudflare Workers, deployed from `main`:
- `camel-bots-worker` (`cloudflare-worker/`): control plane — Discord interactions, web API, builder tools, ops, schedules on Queues + `SchedulerDO` + 1-minute cron, and Discord gateways via `GatewayWorkflow` + `GatewayControlDO`.
- `camel-bots-workerd` (`workerd/`): isolated bot runtime (`BotShardDO`, QuickJS-NG in WASM + per-bot SQLite, zero platform secrets).
- `camel-bots-voice` (`voice-worker/`): one Cloudflare Container per active guild call.
- `camel-bots-scan-login` (`cloudflare-worker/scan-login/`): off-by-default authorized scanner login Worker.

Postgres is PlanetScale through Hyperdrive, blobs and pictures live in R2, analytics use Workers Analytics Engine (and optionally ClickHouse), and email uses Cloudflare Email Sending. `cloudflare-worker/wrangler.jsonc` is the authoritative picture of bindings, routes, and production variables. The Node process (`src/app/main.ts`, `Dockerfile`) runs locally, self-hosted, and in tests.

## Architecture & workflow

- **Branches & deploys.** `main` is production: a push runs CI (`.github/workflows/ci.yml`: 16 test shards, web, Worker checks, e2e), and a green run triggers Deploy (`.github/workflows/deploy.yml`: `npm run migrate` against production `DATABASE_URL`, then `wrangler deploy` for `camel-bots-worker`, plus `camel-bots-workerd` / `camel-bots-voice` when their paths changed, then `GET /healthz?db=1`). Check `gh run list -b main` before assuming a merged commit is live. There is no staging host; gate risky features to team accounts first ([staged-rollouts.md](docs/operations/staged-rollouts.md)).
- **Migrations.** Create migrations with `npm run migration:new -- name` (UTC minute timestamp, never `NNN_`, never edit or rename merged files). Deploy runs `npm run migrate` **before** `wrangler deploy`, so write migrations expand-only (nullable or defaulted columns; destructive drops/renames take two deploys). Details: [docs/migrations.md](docs/migrations.md).
- **camelRun v2.** All builder, manager, bot, and triage agents use camelRun v2 (`BUILDER_V2_TENANT`, `https://run.camelai.com/v2`, over Cloudflare Service Bindings `CAMELRUN_V2`, `CAMELRUN_INGRESS`, `SVG_RENDERER`). Bot source lives in CamelFS repos (`/v2/repos`: default branch for draft, `live` for released commit, `v<N>` tags); built bundles live in `bot_versions` so running bots never depend on camelRun. AI calls (`ctx.ai`, `ctx.decide`, speech, image moderation) use `/v2/*` REST (`src/app/camelrun.ts`), with end-user credits enforced in local Postgres (`src/app/credits.ts`). Voice calls use `/v2/voice/calls` (`src/app/voice-v2/`, OpenAI Realtime default; ElevenLabs behind `VOICE_ELEVENLABS`).

## Key files to read first

- [README.md](README.md), [.env.example](.env.example), [docs/configuration.md](docs/configuration.md)
- `cloudflare-worker/wrangler.jsonc` & `cloudflare-worker/src/worker-node.ts` → `src/app/node.ts`
- `src/app/camelrun.ts`, `src/app/builder-v2.ts`, `src/api/drafts.ts`, `workerd/src/bot-shard-do.ts`, `src/app/voice-v2/`
- [docs/bot-authoring.md](docs/bot-authoring.md) & `src/runtime/bot-sdk.d.ts` (bot SDK surface)
- Prompts (not repo docs): [docs/builder.md](docs/builder.md), [docs/bot-worker.md](docs/bot-worker.md), [docs/bot-manager.md](docs/bot-manager.md)
- Feature docs: [docs/agents.md](docs/agents.md), [docs/storage.md](docs/storage.md), [docs/discord-ui.md](docs/discord-ui.md), [docs/paid-credits.md](docs/paid-credits.md), [docs/rewards.md](docs/rewards.md), [docs/referrals.md](docs/referrals.md), [docs/creators.md](docs/creators.md), [docs/template-starts.md](docs/template-starts.md)
- Operations: [docs/operations/README.md](docs/operations/README.md) (index of runbooks, alerts, secrets, limits, and triage)

## Build and test

**Offload heavy checks to Fly Sprites 2** with `scripts/sprite-test` and the `camel-bots-sprites` skill.
Use flyctl >= 0.5.34 with `fly auth login`, `SPRITE_TOKEN` or `FLY_API_TOKEN`. Each shard runs on its own fork
of [`bots-golden`](docs/ci.md#forks-on-sprites-2). The script destroys each fork after use unless you pass `--keep`.
Only refresh the shared checkpoint from a trusted committed ref. Use `--dirty` for uncommitted work on a job fork.

```sh
scripts/sprite-test                                     # full CI-equivalent pass (6 shards + typecheck + web)
scripts/sprite-test --targeted tests/api.test.ts        # targeted files (or any command: HEAD npm run typecheck)
scripts/sprite-test --status                            # golden checkpoint and forks tracked on this machine
```

Locally (Node 24, matching CI; Docker for Postgres):

```sh
npm ci
npm run build:workerd
npm run typecheck
npm run typecheck:workerd
npm test
cd cloudflare-worker && npm ci && npm run typecheck && npm run deploy:dry-run
cd web && npm ci && npm test && npm run build
```

- **Postgres for tests**: `TEST_DATABASE_URL` defaults to `postgres://postgres:test@127.0.0.1:55432/postgres` (`docker run -d --name camel-bots-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine`). Each test file isolates its own schema.
- **Single test file**: `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts` (requires `workerd/dist/worker.js` built first).
- **OpenAPI**: after changing HTTP API routes/schemas, regenerate both `npm run openapi` and `cd web && npm run gen:api`.
- **CI hygiene**: batch fixes into tested pushes, fix flaky tests instead of rerunning ([docs/ci.md](docs/ci.md#when-main-is-red)).

## Conventions

- **Never print secrets**: no tokens, keys, or `.env` values in output, logs, tests, commits, issues, or PRs. Do not read `~/.config/camel-bots/` secret files or shell history. Ask the human when a command needs credentials.
- **Production config & secrets**: non-secret vars live in `wrangler.jsonc`; secrets are Cloudflare Worker bindings managed via `wrangler secret` / `cloudflare-worker/scripts/sync-secrets.sh` ([docs/operations/manual-secrets.md](docs/operations/manual-secrets.md)).
- **New limits**: default to none. Add one only for an observed problem or real platform risk, with `limitHit`, clear next steps, and a way past it or why none exists ([docs/operations/README.md#budgets-and-limits](docs/operations/README.md#budgets-and-limits)).
- **Plain writing**: short sentences, facts and numbers, no marketing.
- **Ops CLI (`scripts/ops.ts`)**: read-only except explicit write commands (`reply`, `budget`, `referral void`, `reward block/unblock/code`, `creator *`, `public off/unblock`, `ban`/`unban`, `repair migrations/alarms`, `dms pause/resume`, `picture remove`, `image remove`, `definitions --apply`). Run write commands only when an operator explicitly asks.

## Triage (`camel-triage[bot]`)

`camel-triage` reads production ops findings, errors, and builder reports and maintains one GitHub issue per problem in `qaml-ai/camel-bots` (`src/ops/triage.ts`, `src/ops/triage-agent.ts`, [docs/operations/triage-agent.md](docs/operations/triage-agent.md)).

```sh
gh issue list -R qaml-ai/camel-bots --author 'camel-triage[bot]'
gh issue list -R qaml-ai/camel-bots --author 'camel-triage[bot]' --label platform-fault
```

- **Don't edit triage issue titles or bodies**: code rewrites them in place from live occurrences.
- **Use `Refs #N` (not `Fixes #N`)** in PRs and mention the issue's key: triage closes problem issues automatically once occurrences resolve after deploy (`Fixes` closes prematurely and triggers false reopens).
- **Live ops inspection**: `scripts/ops.ts triage|findings|errors|reports|bot|users|health|apps|inbox|changes|code` (reads `~/.config/camel-bots/ops-token`, created by a human via `scripts/ops.ts login`). If missing, ask the human to run it.
- **Prompt changes** to `src/ops/triage-agent.ts` take effect only after an operator runs `scripts/triage-agent.ts --apply`.
