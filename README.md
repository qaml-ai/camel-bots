# camel-bots

Describe a Discord bot, try it, and it is in your server.

camel-bots is the service behind [bots.camelai.com](https://bots.camelai.com) (camelBots). You tell camel-builder, an AI
agent, what bot you want. It writes the bot's TypeScript, runs it against a simulated server so you can try it, and
releases it into your Discord servers, either under the shared "camel" app or under a Discord application of your own.
It is the first application built on [camelRun](https://github.com/qaml-ai/run), the managed-agents runtime it uses
for camel-builder and for the bots' AI.

This repository is the whole product: the Discord control plane, the bot runtime, the web app, the builder's tools
and instructions, the bot templates and the operations tooling. It is what runs in production.

## Contents

- [How it works](#how-it-works)
- [Repository layout](#repository-layout)
- [Quickstart](#quickstart)
- [Configuration](#configuration)
- [Deploying](#deploying)
- [camelRun](#camelrun)
- [Security](#security)
- [Contributing](#contributing)
- [License](#license)

## How it works

A bot is a TypeScript module with a manifest (its commands, events and permissions), handlers, and optionally tools
and a dashboard page ([docs/bot-authoring.md](docs/bot-authoring.md); the type surface is
[src/runtime/bot-sdk.d.ts](src/runtime/bot-sdk.d.ts)). Handlers get a `ctx` object for everything outside their own
code: sending messages, managing the server, per-bot SQLite (`ctx.sql`), AI (`ctx.ai`, `ctx.decide`), HTTP
(`ctx.fetch`), schedules, voice and so on.

The platform owns the Discord connection. Bot code never holds a Discord token or a platform credential, and never
talks to Discord or the network directly: every `ctx` call is a request back to the control plane, which checks it
against the bot's manifest, the server's settings and the platform's limits, and then does the work.

### Production: three Cloudflare Workers

Production runs on Cloudflare, deployed from `main` by [.github/workflows/deploy.yml](.github/workflows/deploy.yml).
The bindings, routes and production variables are in each Worker's `wrangler.jsonc`.

- **Control plane, `camel-bots-worker`** ([cloudflare-worker/](cloudflare-worker/)). Serves Discord interactions
  (`POST /interactions`), the web app and its API, camel-builder's tools (`/builder/mcp`), the MCP server (`/mcp`),
  webhooks and the operator API. Discord gateway connections are held by Cloudflare Workflows (`GatewayWorkflow`),
  one per gateway bucket, fenced and checkpointed by a `GatewayControlDO` Durable Object: buckets for the shared
  app's shards, and buckets for bring-your-own apps. Bring-your-own bot tokens are stored encrypted and are not kept
  in Durable Object storage or Workflow history. Scheduled work runs on Cloudflare Queues, a `SchedulerDO` and a
  one-minute cron. Most of the logic is shared with the Node process below: `cloudflare-worker/src/worker-node.ts`
  adapts requests, cron ticks and queue jobs to [src/app/node.ts](src/app/node.ts).
- **Bot runtime, `camel-bots-workerd`** ([workerd/](workerd/)). Bot code runs in
  [QuickJS-NG](https://github.com/quickjs-ng/quickjs) compiled to WebAssembly, inside a `BotShardDO` Durable Object
  that also holds the bot's SQLite database. The interpreter has no `fetch`, WebSocket, timers, `WebAssembly` or
  `SharedArrayBuffer`; its clock only advances across host calls; each run has a memory cap (32 MiB by default, at most
  64 MiB), a stack cap and CPU and wall-time limits ([workerd/src/quickjs-engine.ts](workerd/src/quickjs-engine.ts)).
  Every `ctx` call other than SQL goes over a WebSocket to the control plane. This Worker has no platform secrets: no
  Discord tokens, camelRun keys or database credentials.
- **Voice, `camel-bots-voice`** ([voice-worker/](voice-worker/)). One Cloudflare Container per guild with an active
  call holds the Discord voice connection; speech recognition and synthesis go through camelRun's voice calls
  ([src/app/voice-v2/](src/app/voice-v2/)).

Postgres (PlanetScale, through Hyperdrive) holds accounts, bots, versions, credits and events. R2 holds bot bundles
and pictures. Workers Analytics Engine (and optionally ClickHouse) holds analytics.

### Self-hosted / Linux: the Node process

The same control plane also runs as a Node process ([src/app/main.ts](src/app/main.ts), [Dockerfile](Dockerfile)).
This is how it runs locally, self-hosted and in the tests (production ran this way on AWS until November 2026; AWS
was retired in December 2026). In this mode:

- Bot code runs in a separate workerd service ([workerd/Dockerfile](workerd/Dockerfile)): the same `BotShardDO` and
  QuickJS-NG engine on the open-source `workerd` binary, with per-bot SQLite on local disk (or a cluster on S3-compatible storage),
  reached at `WORKERD_URL` with a bearer token (`WORKERD_AUTH_TOKEN`). The tests start a local `workerd` from
  `node_modules` instead ([src/runtime/workerd-local.ts](src/runtime/workerd-local.ts)).
- The Node image's entrypoint is a small launcher ([sandbox/launcher.c](sandbox/launcher.c)) that runs untrusted
  picture parsing in confined processes: each under its own uid, with no environment, `no_new_privs` and a seccomp
  filter.
- The Node process connects to Discord's gateway itself (`DISCORD_SHARDS`), and several nodes can split the shards
  between them.

## Repository layout

| Path | What |
|---|---|
| [src/app/](src/app/) | The control plane: [node.ts](src/app/node.ts) (shared by both deploys), [main.ts](src/app/main.ts) (the Node entrypoint), releases, schedules, credits, camelRun client |
| [src/api/](src/api/) | The web API, camel-builder's tools, OAuth and the MCP server ([openapi.json](openapi.json) describes the HTTP API) |
| [src/discord/](src/discord/) | Discord interactions, gateway, REST, permissions and the moderation breaker |
| [src/runtime/](src/runtime/) | Bundling and typechecking bot code, the workerd client, the bot SDK types |
| [src/storage/](src/storage/), [src/db.ts](src/db.ts) | Per-bot SQLite access and Postgres (with the migration runner) |
| [src/ops/](src/ops/) | The operator API, the production watcher, the alert-triage agent |
| [src/shared/](src/shared/) | Code shared with the web app (tiers, free tier, limits) |
| [cloudflare-worker/](cloudflare-worker/) | The production control-plane Worker and its Durable Objects and Workflows |
| [workerd/](workerd/) | The bot runtime (`BotShardDO`, QuickJS-NG engine), for Cloudflare and self-hosted workerd |
| [voice-worker/](voice-worker/) | The voice Worker and its container |
| [web/](web/) | The web app (Vite, React) served at `/` |
| [templates/](templates/) | The modules camel-builder starts bots from ([templates/README.md](templates/README.md)) |
| [examples/](examples/) | Small example bots (`npm run release -- examples/counter-bot ...`) |
| [plugins/chatgpt/](plugins/chatgpt/) | The camelBots app for ChatGPT, a client of `/mcp` |
| [migrations/](migrations/) | Postgres migrations, applied in filename order |
| [scripts/](scripts/) | Release, migrations, the ops CLI, evals, test runner |
| [tests/](tests/) | The test suite (`node:test`) |
| [docs/](docs/) | Design notes, camel-builder's instructions, and the [operations runbooks](docs/operations/README.md) |
| [sandbox/](sandbox/) | The Node image's process launcher |

## Quickstart

You need Node 24 (what CI and the Dockerfile use; `engines` allows 22.12+), Docker for Postgres, and a Linux or macOS
machine.

### Typecheck and tests

```sh
npm ci
npm run build:workerd      # builds workerd/dist/worker.js, which the tests run bot code in
npm run typecheck

docker run -d --name camel-bots-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
npm test                   # every tests/*.test.ts; TEST_DATABASE_URL defaults to the container above
```

One file at a time:

```sh
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts
```

The full suite is large; CI runs it in shards ([.github/workflows/ci.yml](.github/workflows/ci.yml)). Without
Postgres, database tests skip or say where they looked. The other packages have their own checks:

```sh
cd web && npm ci && npm test && npm run build
cd cloudflare-worker && npm ci && npm run typecheck && npm run deploy:dry-run
```

After changing the HTTP API, regenerate `openapi.json` (`npm run openapi`) and the web client
(`cd web && npm run gen:api`); CI fails when either is stale.

### Run it locally (Node process)

1. In the [Discord developer portal](https://discord.com/developers/applications), make an application with a bot
   user and turn on the Message Content intent (and Server Members, for bots that hear members join and leave). Copy
   its token, application id and public key.
2. Start Postgres (above) and a workerd service for bot code:

   ```sh
   docker build -t camel-bots-workerd workerd
   docker run -d --name camel-bots-workerd -p 127.0.0.1:8787:8787 -e WORKERD_AUTH_TOKEN=<random token> camel-bots-workerd
   ```

3. Copy [.env.example](.env.example) to `.env`, fill in the required section (`DATABASE_URL`, `INTERNAL_SECRET`, the
   three Discord values, `CAMELRUN_API_KEY`, `WORKERD_URL`, `WORKERD_AUTH_TOKEN`), set `MAIL=log`, and start:

   ```sh
   set -a; . ./.env; set +a
   npm start
   ```

   The node applies pending migrations, then serves `POST /interactions`, `/healthz` and the gateway on port 8080.
4. Expose it over HTTPS (for example `cloudflared tunnel --url http://localhost:8080`) and set the application's
   Interactions Endpoint URL to `https://<tunnel>/interactions`.
5. For the web app, set `PUBLIC_URL` to the tunnel's address, `DISCORD_CLIENT_SECRET` and `SESSION_SECRET`, and add
   `<PUBLIC_URL>/auth/discord/callback` and `<PUBLIC_URL>/auth/install/callback` to the application's OAuth2 redirects.
   Build the web app with `npm run build:web`.
6. Install the app in a test server
   (`https://discord.com/oauth2/authorize?client_id=<application id>&scope=bot+applications.commands&permissions=274877992000`)
   and release an example bot into a channel:

   ```sh
   npm run release -- examples/counter-bot --bot counter --guild <guild id> --channel <channel id>
   ```

   Then try `/counter add`, the +1 button, and `@<app> hello` in that channel.

camel-builder and bots' AI need a camelRun tenant (`CAMELRUN_API_KEY`, `BUILDER_V2_TENANT`). Without one, released
bots run, but AI calls fail.

## Configuration

[.env.example](.env.example) lists every environment variable the code reads, grouped, with placeholders. The ones
that matter first:

| Variable | What it is for |
|---|---|
| `DATABASE_URL` | Postgres connection. The Node process migrates it at start; production runs `npm run migrate` before each deploy. |
| `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` | The shared Discord application. |
| `INTERNAL_SECRET` | Shared secret between nodes and with the voice worker. |
| `CAMELRUN_API_KEY`, `CAMELRUN_URL`, `BUILDER_V2_TENANT` | camelRun access for AI calls, camel-builder and bots' agents. |
| `WORKERD_URL`, `WORKERD_AUTH_TOKEN` | Where bot code runs (Node process) and the token workerd requires. |
| `PUBLIC_URL`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` | Turn on the web app, API, builder tools and sign-in. |
| `TOKEN_ENCRYPTION_KEY` or `TOKEN_KMS_KEY_ID` | Encrypt bring-your-own apps' bot tokens; needed for own apps. |
| `OBJECT_STORE_*` | S3-compatible storage (Cloudflare R2, MinIO, ...) for the Node process's bot bundles and snapshots. |
| `MAIL` | `log` sends no email, for local runs. |

Product switches (voice, tiers, paid credits, Stripe, referrals, Twitch, Roblox, triage and so on) are off or have
safe defaults when unset. [docs/configuration.md](docs/configuration.md) has the longer notes on each, and
[cloudflare-worker/wrangler.jsonc](cloudflare-worker/wrangler.jsonc) shows production's values.

## Deploying

Production deploys from `main`: a green CI run triggers [deploy.yml](.github/workflows/deploy.yml), which applies
pending Postgres migrations (`npm run migrate`), then runs `wrangler deploy` for `camel-bots-worker` and, when their
code changed, `camel-bots-workerd` and `camel-bots-voice`, then checks `/healthz` on both hosts. Migrations are
written expand-only because they ship before the code that uses them ([docs/migrations.md](docs/migrations.md)).

To run your own deployment, change the account-specific values in the three `wrangler.jsonc` files (routes,
Hyperdrive id, bucket names, service names, `vars`), create the resources they bind, and set the Worker secrets
(`cloudflare-worker/scripts/sync-secrets.sh` lists them). Deploys, rollbacks, settings and secrets are covered in
[docs/operations/](docs/operations/README.md); [docs/ci.md](docs/ci.md) covers CI. The team keeps secret values in
AWS Secrets Manager and copies them to the Worker with `sync-secrets.sh`; that is a secret store, not a runtime
dependency, and any store works for your own deployment.

## camelRun

[camelRun](https://github.com/qaml-ai/run) (AGPL-3.0) is the managed-agents runtime camel-bots is built on. camel-bots
calls its v2 API ([src/app/camelrun.ts](src/app/camelrun.ts), [src/app/builder-v2.ts](src/app/builder-v2.ts)) for:

- **camel-builder**, the agent that writes bots, and each bot's **manager** agent
  ([src/api/bot-managers.ts](src/api/bot-managers.ts)); camelRun calls back into camel-bots for their tools at
  `/builder/mcp/v2`.
- **Bot source**: a repository per bot in camelRun's file store, with a branch for the draft and tags for released
  versions ([src/api/drafts.ts](src/api/drafts.ts), [src/app/versions.ts](src/app/versions.ts)). Built bundles are
  kept by camel-bots, so running bots do not depend on camelRun.
- **Bots' AI**: `ctx.ai`, `ctx.decide`, images, speech and bots' own agents. End-user credits and spend limits are
  kept in camel-bots' Postgres ([src/app/credits.ts](src/app/credits.ts)) and passed to camelRun per run.
- **Voice calls**: `/v2/voice/calls`, with camel-bots holding the Discord audio.

camel-bots reaches camelRun over HTTP and Cloudflare service bindings, through camelRun's client package
(`@camelai/run`, MIT). It does not include camelRun's code.

## Security

Please report vulnerabilities privately; see [SECURITY.md](SECURITY.md). Do not open public issues for them.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents and people new to the code should also read
[AGENTS.md](AGENTS.md), which covers the conventions and the current state of the deploy in more detail.

## License

[MIT](LICENSE), copyright (c) 2026 camelAI / qaml-ai. camelRun, which this service calls, is a separate project under
its own license.
