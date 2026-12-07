# camel-bots

Describe a Discord bot, try it in a simulated server, and ship it to Discord.

`camel-bots` is the open-source codebase behind [bots.camelai.com](https://bots.camelai.com). It turns natural-language prompts into running TypeScript Discord bots, hosted under a shared Discord application or under your own Discord app.

- **AI bot builder** — powered by [camelRun](https://github.com/qaml-ai/run) (`@camelai/run`), writing TypeScript against a typed bot SDK ([`src/runtime/bot-sdk.d.ts`](src/runtime/bot-sdk.d.ts), [`docs/bot-authoring.md`](docs/bot-authoring.md)).
- **Isolated bot runtime** — each bot executes inside QuickJS-NG compiled to WebAssembly with its own SQLite database (`ctx.sql`) and strict CPU, memory, and wall-time limits.
- **Full Discord surface** — slash commands, message and reaction handlers, buttons/modals, scheduled jobs and alarms, dashboard pages, and real-time voice calls.
- **Bring-your-own Discord app** — run under one shared app with one-click install, or connect your own Discord application with AES-256-GCM encrypted tokens.

## How it works

Bot code never holds Discord tokens or platform credentials and never accesses the network directly. Every `ctx.*` call goes over a capability boundary back to the control plane, which enforces manifest permissions, server settings, and rate limits before talking to Discord or external APIs.

### Cloudflare Workers architecture

Production runs as three Cloudflare Workers backed by Postgres, R2, and camelRun:

- **Control plane (`camel-bots-worker`, [`cloudflare-worker/`](cloudflare-worker/))** — serves Discord interactions (`POST /interactions`), the React web app and HTTP API, builder/manager MCP tools (`/builder/mcp/v2`), `/mcp`, webhooks, and ops routes. Discord gateway connections run on Cloudflare Workflows (`GatewayWorkflow`) coordinated by `GatewayControlDO`; schedules and background sweeps run on Queues, `SchedulerDO`, and a 1-minute cron.
- **Bot runtime (`camel-bots-workerd`, [`workerd/`](workerd/))** — runs untrusted bot code inside QuickJS-NG WASM in a `BotShardDO` Durable Object alongside the bot's SQLite database. Holds zero platform secrets.
- **Voice (`camel-bots-voice`, [`voice-worker/`](voice-worker/))** — runs one Cloudflare Container per active guild call to bridge Discord voice audio with camelRun `/v2/voice/calls`.
- **Storage & AI** — Postgres (via Hyperdrive) stores accounts, bots, versions, credits, and events; R2 stores bot bundles and pictures; Workers Analytics Engine (and optionally ClickHouse) stores telemetry; [camelRun](https://github.com/qaml-ai/run) provides builder/manager agents, bot AI (`ctx.ai`, `ctx.decide`, agents, speech), and per-bot CamelFS source repositories.

### Repository layout

| Path | Description |
|---|---|
| [`src/`](src/) | Shared control plane (`app/`, `api/`, `discord/`, `runtime/`, `storage/`, `ops/`, `shared/`) |
| [`cloudflare-worker/`](cloudflare-worker/) | Production control-plane Worker, Durable Objects, Workflows, and `scan-login/` |
| [`workerd/`](workerd/) | Isolated QuickJS-NG + SQLite bot runtime (`BotShardDO`) and self-host container |
| [`voice-worker/`](voice-worker/) | Voice Worker and per-guild Discord voice container |
| [`web/`](web/) | React + Vite web app served at `/` |
| [`templates/`](templates/), [`examples/`](examples/) | Starting bot templates and runnable examples |
| [`migrations/`](migrations/) | Expand-only Postgres migrations applied in filename order |
| [`docs/`](docs/) | Bot authoring, SDK, configuration, and operations docs |

## Quickstart

Requires **Node 24** (`engines` allows `>=22.12`) and **Docker** (for local Postgres and `workerd`).

### Run tests and typechecks

```sh
npm ci
npm run build:workerd
npm run typecheck

docker run -d --name camel-bots-pg -e POSTGRES_PASSWORD=test -p 127.0.0.1:55432:5432 postgres:16-alpine
npm test
```

Run a single test file:

```sh
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<file>.test.ts
```

Other packages:

```sh
cd web && npm ci && npm test && npm run build
cd cloudflare-worker && npm ci && npm run typecheck && npm run deploy:dry-run
```

### Run locally (Node process)

The same control plane runs locally or self-hosted as a Node process ([`src/app/main.ts`](src/app/main.ts), [`Dockerfile`](Dockerfile)):

1. Create a Discord application in the [Discord Developer Portal](https://discord.com/developers/applications) with a bot user and the Message Content intent. Copy its bot token, application ID, and public key.
2. Start Postgres (above) and a local `workerd` bot-runtime container:

   ```sh
   docker build -t camel-bots-workerd workerd
   docker run -d --name camel-bots-workerd -p 127.0.0.1:8787:8787 \
     -e WORKERD_AUTH_TOKEN=<random-token> camel-bots-workerd
   ```

3. Copy [`.env.example`](.env.example) to `.env`, fill in the required variables (`DATABASE_URL`, `INTERNAL_SECRET`, `DISCORD_*`, `CAMELRUN_API_KEY`, `WORKERD_URL`, `WORKERD_AUTH_TOKEN`), set `MAIL=log`, and start:

   ```sh
   set -a; . ./.env; set +a
   npm start
   ```

   Pending Postgres migrations run automatically at startup, then the server listens on port `8080`.
4. Expose port `8080` over HTTPS (e.g. `cloudflared tunnel --url http://localhost:8080`) and set your Discord app's **Interactions Endpoint URL** to `https://<tunnel>/interactions`.
5. For the web UI, set `PUBLIC_URL`, `DISCORD_CLIENT_SECRET`, and `SESSION_SECRET`, register `<PUBLIC_URL>/auth/discord/callback` and `<PUBLIC_URL>/auth/install/callback` in Discord OAuth2 settings, and run `npm run build:web`.
6. Release an example bot into a channel:

   ```sh
   npm run release -- examples/counter-bot --bot counter --guild <guild-id> --channel <channel-id>
   ```

## Deploying on Cloudflare

1. Update the account-specific settings in [`cloudflare-worker/wrangler.jsonc`](cloudflare-worker/wrangler.jsonc), [`workerd/wrangler.jsonc`](workerd/wrangler.jsonc), and [`voice-worker/wrangler.jsonc`](voice-worker/wrangler.jsonc) (custom domains, Hyperdrive ID, R2 bucket names, service bindings, and `vars`).
2. Apply Postgres migrations before deploying:

   ```sh
   DATABASE_URL=... npm run migrate
   ```

3. Upload Worker secrets via `wrangler secret put` or bulk-upload from a local `0600` env file (`~/.config/camel-bots/secrets.env` by default):

   ```sh
   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... cloudflare-worker/scripts/sync-secrets.sh
   ```

4. Build the web app and deploy the Workers:

   ```sh
   npm run build:web
   (cd workerd && npm ci && npx wrangler deploy)
   (cd voice-worker && npm ci && npx wrangler deploy)
   (cd cloudflare-worker && npm ci && npx wrangler deploy)
   ```

See [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) for the automated CI-gated deployment pipeline.

## Configuration

See [`.env.example`](.env.example) for the complete grouped list of environment variables and [`docs/configuration.md`](docs/configuration.md) for detailed notes.

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection string (`npm run migrate` for Workers; auto-migrated on Node startup). |
| `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` | Shared Discord application credentials. |
| `INTERNAL_SECRET` | Shared secret for internal service/node requests and the voice worker. |
| `CAMELRUN_API_KEY`, `CAMELRUN_URL`, `BUILDER_V2_TENANT` | camelRun credentials for AI calls, camel-builder, and bot managers. |
| `WORKERD_URL`, `WORKERD_AUTH_TOKEN` | Bot runtime endpoint and bearer token (Node process). |
| `PUBLIC_URL`, `DISCORD_CLIENT_SECRET`, `SESSION_SECRET` | Enables the web app, HTTP API, OAuth sign-in, and MCP endpoints. |
| `TOKEN_ENCRYPTION_KEY` | 32-byte AES-256-GCM key (64 hex chars) for sealing bring-your-own Discord app tokens. |
| `OBJECT_STORE_*` | S3-compatible object store (Cloudflare R2, MinIO, etc.) for Node self-hosting. |
| `MAIL` | Set to `log` to log emails locally without sending. |

## Contributing & Security

- Contributions are welcome — see [`CONTRIBUTING.md`](CONTRIBUTING.md).
- Please report security vulnerabilities privately — see [`SECURITY.md`](SECURITY.md).

## License

[MIT](LICENSE), Copyright (c) 2026 camelAI / qaml-ai. [camelRun](https://github.com/qaml-ai/run) is a separate project under its own license.
