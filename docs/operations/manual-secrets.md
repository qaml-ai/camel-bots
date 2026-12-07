# Managing Worker secrets

Cloudflare Worker secrets on `camel-bots-worker` are the source of truth in production. Set or rotate a single binding via Wrangler or the Cloudflare dashboard, or bulk-upload from a private local env file.

See [Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/).

## Single secret

```sh
cd cloudflare-worker
npx wrangler secret put OPS_READ_TOKEN
npx wrangler secret list
```

`wrangler secret put` prompts for the value interactively and deploys a new version immediately. `wrangler secret list` prints binding names only.

## Bulk upload (`sync-secrets.sh`)

[`cloudflare-worker/scripts/sync-secrets.sh`](../../cloudflare-worker/scripts/sync-secrets.sh) bulk-uploads an allowlisted set of secrets from a local `0600` env file via `wrangler secret bulk`, without printing any secret values:

```sh
CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... cloudflare-worker/scripts/sync-secrets.sh
```

- **Default file**: `~/.config/camel-bots/secrets.env` (override with a path argument or `CAMEL_BOTS_SECRETS_FILE`). The script refuses any file that is group- or world-readable (`chmod 600` required).
- **Format**: shell-quoted `NAME='value'` lines (`#` comments and multi-line values supported). Keys outside the script's allowlist are skipped and listed by name only.
- **Derived bindings**: automatically sets `OBJECT_STORE_ENDPOINT`, `PAGES_PICTURE_ENDPOINT`, and `CF_ANALYTICS_ACCOUNT_ID` from `CLOUDFLARE_ACCOUNT_ID`, and maps `PLANETSCALE_DATABASE_URL` to `DATABASE_URL` when `DATABASE_URL` is not set directly.

Keep the local env file outside the repository.

## Read-only ops token (`OPS_READ_TOKEN`)

Generate with `openssl rand -hex 32`. The Worker accepts a comma-separated list during rotation. Verify that an unauthenticated request to `/api/ops/health` returns `401` and a request with the new bearer returns `200` (pass the header via stdin `curl -H @-` to keep it out of process arguments). See [token scope and rotation](observability.md#the-read-only-ops-token-ops_read_token).

## GitHub App credentials (triage)

Set `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY` (numeric IDs and the full PEM with begin/end lines; the app needs Issues read/write access on the target repository). After uploading, check Workers Logs for `triage_off` or GitHub auth errors. See the [triage runbook](triage-agent.md).
