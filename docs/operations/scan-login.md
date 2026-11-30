# Scan login

An authorized scanner can open `https://<deployment-host>/__scan/login?t=<token>` and follow the `303` to `/` with its new `__Host-camel_session` cookie. The token expires after 15 minutes and can start one session. The session lasts 30 days and has the designated account's usual permissions, with no Discord credentials.

## Set up a deployment

1. Deploy the app Worker with the account and token migrations. The production workflow runs `npm run migrate` before `wrangler deploy`. Provision a dedicated account as described below and use its `scan_…` ID. Keep the account out of `OPS_MCP_USERS` and give it only the test resources needed for the engagement.
2. Enable the app Worker only after the ingress route and log filtering in the next two steps are in place. Set `APP_WRANGLER_CONFIG` to the intended app Worker's config path. The checked-in app config targets production, and both `bots.camelai.com` and `bots-next.camelai.com` use that Worker. An isolated deployment needs its own Worker name and configuration. Use `wrangler secret put` for every binding because the next deploy can drop dashboard plaintext variables.

   ```sh
   npx wrangler secret put SCAN_LOGIN_SECRET --config "$APP_WRANGLER_CONFIG"
   npx wrangler secret put SCAN_LOGIN_USER --config "$APP_WRANGLER_CONFIG"
   npx wrangler secret put SCAN_LOGIN_IPS --config "$APP_WRANGLER_CONFIG"
   ```

   | Variable | Value |
   | --- | --- |
   | `SCAN_LOGIN_SECRET` | A deployment-specific secret generated from at least 32 random bytes. Set it as a Worker secret binding. |
   | `SCAN_LOGIN_USER` | The dedicated scan account ID on this deployment. |
   | `SCAN_LOGIN_IPS` | The authorized scanner egress IPv4 addresses, comma-separated. Both `203.0.113.9/32` and `203.0.113.9` are accepted. |

   The app Worker logs `scan_login_off` during startup when it cannot enable scan login. Check the reason and any missing binding names before starting the engagement.

3. Deploy `infra/cloudflare/scan-login.ts` to a Workers **Route** in front of the app's Worker Custom Domain, `DEPLOYMENT_HOST/__scan/login*`. The `*` makes the route match URLs with a query string. Keep the route fail closed and use `wrangler secret put SCAN_LOGIN_SECRET --config "$INGRESS_WRANGLER_CONFIG"` to set the same secret on the ingress Worker. Point `INGRESS_WRANGLER_CONFIG` at `infra/cloudflare/wrangler.scan-login.jsonc` for production or at a config with a separate Worker name for an isolated deployment. A private-origin fetch on that same hostname reaches the app Worker after the ingress Worker strips the query. [Cloudflare Custom Domains and Routes](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#interaction-with-routes)
4. Keep invocation logs, traces, and Logpush off for the ingress Worker. Exclude the scan path from request, security, and debug logs that record the original query string or handoff headers. For HTTP Request Logpush use `ClientRequestPath` in place of `ClientRequestURI`, or exclude the scan path. Ensure the scanner treats the target URL as a credential. Send a dummy query token and check the deployment's logs for it before supplying a real one. If any layer retains it, leave scan login disabled until that layer is fixed. [Cloudflare request log fields](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/zone/http_requests/)

The ingress Worker rejects requests carrying `CF-Worker` or `X-Real-IP` before signing `CF-Connecting-IP`. Cloudflare adds `CF-Worker` to Worker subrequests and can strip `X-Real-IP` after using it to set `CF-Connecting-IP` in same-zone subrequests. The Worker forwards the IP, a keyed token hash, and a separate HMAC over both. It replaces the incoming headers and removes the entire query string. The app verifies the HMAC before counting or redeeming. An actor with control of the zone can still spoof the IP. Treat the single-use token as the credential and the IP allowlist as a secondary restriction. [Cloudflare HTTP headers](https://developers.cloudflare.com/fundamentals/reference/http-headers/)

### Two things the first live deployment taught us

- **The ingress must fetch a hostname its own route does not cover.** A Workers route matches by path, so fetching
  `HOST/__scan/login` back from the Worker that is bound to `HOST/__scan/login*` re-enters the same Worker; the
  subrequest then carries `cf-worker`, which the guard refuses, and every scan gets `403`. Set
  `SCAN_LOGIN_ORIGIN=<app hostname>` on the ingress Worker (a name the route does not cover) and it reaches the app
  directly. The session is server-side, so the cookie the scanner receives is still valid for the host it talks to.
- **`x-real-ip` is not a usable subrequest marker.** The edge sets it on ordinary external requests too (observed:
  an external scan arrived with `x-real-ip` equal to `cf-connecting-ip`), so rejecting it refuses every real scan.
  `cf-worker` is the marker Cloudflare adds to fetch subrequests; that is what the guard checks.

## Admin MCP

After applying the account and token migrations, set the admin bearer with `wrangler secret put OPS_ADMIN_TOKEN --config "$APP_WRANGLER_CONFIG"`. Use a value distinct from `OPS_TOKEN` and every value in `OPS_READ_TOKEN`. Connect to `/ops/admin/mcp` over HTTPS with `Authorization: Bearer <OPS_ADMIN_TOKEN>`. The team endpoint at `/ops/mcp` continues to use its existing OAuth and tool access rules.

The admin MCP tools are `scan_account_list`, `scan_account_create`, `scan_account_remove`, `scan_login_mint`, and `scan_login_revoke`. Create and remove take `name`. Names are case-sensitive and can have up to 100 characters. Use the `account.id` from create as `SCAN_LOGIN_USER`. Repeating create returns the existing ID. Repeating remove returns `changed: false`. An account must be free of bots and Discord apps before removal. Removing it revokes its sessions, scan tokens, OAuth grants and their access and refresh tokens, and pending authorization codes.

Keep request and response body capture off for the admin endpoint because the mint response contains a credential.

With `OPS_ADMIN_TOKEN` in your shell environment, create an account over MCP.

```sh
node --experimental-strip-types scripts/scan-account.ts --ops-url 'https://<deployment-host>' create 'Drost Edge'
```

Use `list` or `remove 'Drost Edge'` in place of `create 'Drost Edge'`. The previous `/ops/scan-account` POST also uses the same account manager.

## Mint a token

With `OPS_ADMIN_TOKEN` in the shell environment, use a private output directory and a filename that does not yet exist.

```sh
node --experimental-strip-types --disable-warning=ExperimentalWarning scripts/scan-login.ts --ops-url 'https://<deployment-host>' /private/path/scan-token
```

The script calls `scan_login_mint` for the configured account and writes the token to a mode `0600` file. It prints the hash prefix for `scan_login_revoke`, which takes `{ "hashPrefix": "…" }` and revokes an unused, unexpired token. Mint and revoke audit events record that prefix. Read the file privately, give the scanner the URL over its credential channel, and remove the file after use.

Both scripts accept `OPS_URL` in place of `--ops-url`. With neither set, they use `DATABASE_URL` if configured. The direct mint fallback also needs `SCAN_LOGIN_SECRET` and `SCAN_LOGIN_USER`. Both mint paths require an active dedicated scan account and audit the token's hash prefix.

When disabled the route returns `404`. Wrong IPs, malformed or expired tokens, unknown or spent tokens, and accounts outside the active scan-account set return the same `403`. The in-memory per-client limiter admits 10 signed attempts per allowed IP per minute per Worker isolate or Node process, then returns `429`. Success records `scan_login` in `ops_events` with the account ID, the client IP, and 12 hex characters of the keyed token hash. `scan_login_tokens.session_id` records the original session ID. Join it to `sessions` to find a session that is still present. Redemption, session creation, and the audit event commit together.

After the engagement, unset `SCAN_LOGIN_SECRET` on the app Worker and remove the ingress Worker route and secret binding. Remove the dedicated scan account with `scan_account_remove` to revoke its existing sessions and OAuth access.
