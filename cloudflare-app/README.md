# camel-bots on Cloudflare Containers

Runs the existing `camel-bots` Node 22 application (`../Dockerfile`) natively on **Cloudflare Containers**, backed by:
- **PlanetScale Postgres** (`DATABASE_URL`)
- **Cloudflare Durable Objects (`camel-bots-workerd`)** for per-bot SQLite + QuickJS-NG execution
- **Cloudflare R2 (`camel-bots-blobs`, `camel-bots-pictures`)** for object storage & dormant shard archives
- **Cloudflare Workers Analytics Engine (`camel_bots_events`)** for OLAP telemetry
- **AES-256-GCM (`TOKEN_ENCRYPTION_KEY`)** + **Cloudflare Email Sending (`CF_EMAIL_SENDING=true`)** (zero AWS SDK calls)

## Secrets to Provision

Before deploying, set the required secrets via `npx wrangler secret put <NAME>`:
- `DATABASE_URL` (PlanetScale Postgres connection string)
- `INTERNAL_SECRET`, `SESSION_SECRET`, `OPS_TOKEN`
- `DISCORD_TOKEN`, `DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_CLIENT_SECRET`
- `DISCORD_SIGNIN_CLIENT_ID`, `DISCORD_SIGNIN_CLIENT_SECRET` (if enabled)
- `CAMELRUN_API_KEY`, `CAMELRUN_WEBHOOK_SECRET`, `BUILDER_V2_TENANT`
- `WORKERD_AUTH_TOKEN`
- `TOKEN_ENCRYPTION_KEY` (32-byte AES-256-GCM key matching migrated Postgres rows)
- `OBJECT_STORE_ENDPOINT`, `OBJECT_STORE_ACCESS_KEY_ID`, `OBJECT_STORE_SECRET_ACCESS_KEY`
- `CF_ANALYTICS_ACCOUNT_ID`, `CF_ANALYTICS_API_TOKEN` (also powers Cloudflare Email Sending on `mail.camelai.com`)
- Optional feature secrets: `OPS_READ_TOKEN`, `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`, `ROBLOX_CLIENT_ID`, `ROBLOX_CLIENT_SECRET`, `ERLC_API_KEY`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_EVENTSUB_SECRET`, `BOT_JOURNEY_SALES_SECRET`, `BOT_JOURNEY_EXPORT_SECRET`

## Deploy

```bash
cd cloudflare-app
npm install
npm run typecheck
npm run deploy
```

Note: Cloudflare Containers builds/runs `linux/amd64` images automatically via `wrangler deploy`.
