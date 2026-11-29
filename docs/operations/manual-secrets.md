# Adding or rotating an optional Worker secret

Production reads secret bindings on `camel-bots-worker`. Operators can set a binding in Cloudflare Workers & Pages
under the Worker's **Settings**, or use Wrangler from `cloudflare-worker/`. Wrangler's `secret put` deploys a new
version immediately. For a credential set, use `secret bulk` to update the bindings together.
[Cloudflare Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

```sh
cd cloudflare-worker
npx wrangler secret put OPS_READ_TOKEN
npx wrangler secret bulk /path/to/protected-github-app-secrets.json
npx wrangler secret list
```

Use the Wrangler prompt for a single value. For bulk upload, use a private file with the binding names as JSON keys.
Keep the file out of the repo and remove it after the upload. `secret list` shows binding names.

## Read-only ops token

Generate the value with `openssl rand -hex 32` and store it directly in the approved secret store. The Worker
accepts a comma-separated list for rotation. For verification, check that an unauthenticated request to
`/api/ops/health` returns 401 and that a request with the new bearer returns 200. Pass the authorization header
through stdin (`curl -H @-`) to keep it out of process arguments. Check for the token's hashed ID in the
`ops_read_token` event in Workers Logs. See [token scope and rotation](observability.md#the-read-only-ops-token-ops_read_token).

## GitHub App credentials

Use `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY`. The app ID and installation ID are
numeric. Keep the complete PEM, including its begin and end lines. The app is installed on `qaml-ai/camel-bots`
with Issues read/write access. After deploying the bindings, check triage status and Workers Logs for
`triage_off` or GitHub authentication errors. See the [triage runbook](triage-agent.md).

## AWS-backed sources

`infra/secrets.sh` manages the AWS copies for retained consumers. For bindings that still use AWS as their
source, keep the AWS copy in sync with the Worker. The
[bulk sync script](../../cloudflare-worker/scripts/sync-secrets.sh) copies the values it can read from its AWS
allowlist into the Worker. Check the full allowlist before using it, since it can update several bindings.
Writing an AWS value alone leaves the current Worker binding in place.
