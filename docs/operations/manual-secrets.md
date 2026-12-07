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

## The secret store of record

AWS Secrets Manager (`camel-bots/<NAME>`, us-west-2) is where the team keeps the values of record. It is a secret
store only: nothing in production reads it at runtime, and no workflow has AWS credentials. To set or rotate a value
there, use the AWS console or `aws secretsmanager put-secret-value --secret-id camel-bots/<NAME> --secret-string
file://<private file>` (never on the command line), then copy it to the Worker with `wrangler secret put` as above, or
with the [bulk sync script](../../cloudflare-worker/scripts/sync-secrets.sh), which copies every value it can read
from its allowlist into the Worker. Check the full allowlist before using it, since it can update several bindings.
Writing a Secrets Manager value alone leaves the current Worker binding in place. (Until December 2026,
`infra/secrets.sh` wrapped these writes; it was removed with the rest of the AWS infrastructure.)
