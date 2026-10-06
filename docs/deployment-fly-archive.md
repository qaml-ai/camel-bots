# Historical Fly verification — retired from the active flow

# Deployment handoff — live test passed and paid test resources torn down

Latest setup checkpoint (2026-10-06 UTC): the official Fly CLI is installed at `/Users/miguelsalinas/.fly/bin/flyctl`, verified as `v0.4.112` (darwin/arm64). Miguel confirmed user-operated CLI login; `flyctl auth whoami` verified `miguel@camelai.com`. The dashboard used the label `miguel-salinas-549`, but authenticated CLI organization metadata identifies the approved Miguel Salinas personal organization as canonical slug `personal`. The dashboard label was rejected by app creation; the first attempt created nothing. CLI app listing under `personal` was then verified empty before the dedicated app was created. Browser sign-in does not provide the control server an API token. The boolean-only local checker now reports `CAMELAI_API_KEY` present, `FLY_API_TOKEN` absent, and `ALLOW_LIVE_FLY` disabled. Presence does not verify key validity, account ownership or available credit. Docker Engine 29.3.1 exists. The authenticated camelRun documentation connector identifies a separate `chatgpt-review` tenant; do not use that identity for Miguel's paid runs or credential creation. Do not read arbitrary credential stores to manufacture access.

Current local runner image was built from the trusted lockfile. No public deployment, live Discord message, auth grant, repo push, or DNS change was made. `bots.camelai.com` remains pending approval; source-thread checks found it inherits an old wildcard ALB, so an explicit override is necessary if selected. This project does not use Sites or the previous AWS prototype's approval.

## Current authorized setup checkpoint

Miguel approved a private two-hour live test with a maximum US$1 Fly spend and US$1 model spend, followed by evidence capture and deletion of the temporary Machine/disk. He subsequently approved installation of the new test bot into Camel Bots Test with only View Channels + Send Messages and up to five test messages in its `#general`. One approved empty Fly app has now been created; no Machine/volume or test message exists, and the test clock has not started. Miguel has additionally approved official Fly CLI installation and a dedicated test app on a separate private network. Public hosting/DNS and expanded grants remain unapproved. Discord and camelRun secret entry have been completed by Miguel; Fly authentication and app-token creation remain user-operated handoffs.

The private Discord server **Camel Bots Test** is created under Miguel's signed-in account. Guild ID: `1556799757756661770`; empty `#general` channel ID: `1556799758314635327`. No invitations or messages were sent. New personal application/bot **Camel Test Bot**, ID `1556800379226951682`, is verified after Miguel accepted the Discord Developer Terms and Developer Policy and manually completed hCaptcha. This test app has Public Bot off, user installation disabled, no default install link, and no privileged intents. Miguel has completed private token entry, and the main task verified the successful Discord OAuth page: Camel Test Bot is installed in Camel Bots Test. Installation evidence is [the success page](evidence/discord-install-success.jpg). Existing production Camel application `1555299692039118868` was not changed.

See [server creation evidence](evidence/discord-server-created.jpg), [application creation](evidence/discord-application-created.jpg), and [private bot settings](evidence/discord-bot-private.jpg). Discord identity choice remains pending: creating a test application is preparation, not a decision about the product's shared-versus-customer-owned connector model.

The Discord secret was entered privately by Miguel in mode-600, Git-ignored `.data/discord-secrets.env`. Local read-only verification reports token present and guild exactly `1556799757756661770`; the file was verified ignored/mode 600 using metadata only. No credential value was printed. Presence does not authenticate the token. Importing it into an approved Fly test app still requires explicit destination approval. Installation requested only `bot` scope with View Channels + Send Messages (`3072`) for Camel Bots Test. The human CAPTCHA step is complete and installation success is verified by the main task. Do not add Message Content intent or Administrator for this slice.

Miguel confirmed camelRun key entry with **added** at 00:02 UTC. Running `node scripts/check-credentials.mjs` reports Discord token present, authorized guild matches, camelRun key present, Fly token absent, and live Fly disabled. This command makes no network calls and never prints values. The server credential file `.env.local` was verified Git-ignored/mode 600 using metadata only. Current test message count is **0/5**. One empty private-network Fly app now exists; there are zero Machines, volumes and allocated IPs. No live model run occurred and the test clock has not started.

## Smallest first live approval bundle

The two-hour US$1 Fly / US$1 model test budget is approved. Remaining setup permissions and credentials must be obtained specifically for this test:

1. One Fly organization/account, chosen by Miguel; user performs any account creation/legal/billing/auth prompts. Existing access must be granted specifically to this application. No payment setup is currently authorized.
2. One per-bot Fly app on a unique custom private network; one shared-cpu-1x 256 MB Machine in `iad`; one encrypted 1 GB volume in the same region; no public runner service/IP; one trusted image in Fly registry. Image push and paid app/volume/Machine creation require this approval.
3. Private control server can remain on this Mac initially, so domain and public hosting are unnecessary for the first bot test. A later web deployment needs one separate control Machine (recommend 512 MB) + 1 GB encrypted control volume, TLS, >=12-character owner password, and the approved domain/DNS record. No default wildcard replacement or public exposure without approval.
4. Discord identity choice and explicit authorized guild. The user creates/selects the application and enters existing/new bot token through the secure provider/terminal flow; no token in chat. Add only server-side app secrets `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. Request Guilds + GuildMessages; install with View Channel/Send Messages; no Administrator/Message Content intent for the mention slice. Approve at most a few clearly identified live test replies.
5. Server-side camelRun key approval/handoff. Following the installed setup skill, the user adds the API key privately to `.env.local`, never here. Approve at most four build attempts with $0.25 requested/run budget ($1 requested model ceiling), subject to runtime overhead/storage fees. No card verification or key creation has been performed.
6. Configure one bot binding and its expiry only after resources/identity are verified. Stop runtime automatically at two hours, and request/perform specifically approved teardown of test Machine/app/volume/image afterward. Volume deletion destroys bot data; back it up first if it matters. A stopped Machine/volume still incurs storage costs. Confirm teardown by resource IDs.

Indicative pricing checked in Fly's current official documentation: 256 MB always-on worker $2.19/30 days in low-cost US regions, 1 GB volume $0.15/month; roughly $2.34/bot/month before egress and snapshots. A 512 MB control Machine is $3.69/month plus its 1 GB volume ($0.15), giving roughly $6.18/month for one bot + controller before other charges. Two-hour bot compute+volume is roughly $0.0065, but allow US$1 for storage/network/build effects. Region/account-specific pricing must be checked at provisioning. These are estimates, not a quote or hard provider billing cap. See https://fly.io/docs/about/pricing/ .

## Secure user actions after approval

- camelRun: open https://run.camelai.com/console/tokens and complete approved key setup yourself; put `CAMELAI_API_KEY` in this repo's ignored `.env.local` using your editor. Do not send it in chat. Installed skill `node_modules/@camelai/run/docs/SKILL.md` says: “If there is no key, stop and tell the user…”; the live-run verification is waiting on this credential. Independent local work was explicitly authorized to continue.
- Fly: official CLI installation, user-operated login, identity verification and dedicated private-network app creation are complete. The remaining credential handoff is user-run `node --import tsx scripts/secure-fly-handoff.ts`, described below; it requires typed consent for the app token and exact Discord-secret destination. Do not expose account/org management credentials to any runner.
- Discord: complete developer portal/invite and secret entry yourself after selecting BYOB/managed. The setup UI deliberately accepts no bot token while this decision is pending.

## Live binding contract (prepared; not configured)

`FLY_BINDINGS_FILE` points to an ignored JSON file mapping internal bot UUID to:

```json
{
  "BOT_UUID": {
    "app": "approved-app-name",
    "volumeId": "vol_APPROVEDID",
    "network": "bot-unique-approved-name",
    "expiresAt": "APPROVED_ISO_UTC_DEADLINE"
  }
}
```

Set `RUNNER_IMAGE=registry.fly.io/approved-image@sha256:...`, `FLY_ORG`, `FLY_API_TOKEN`, `ALLOW_LIVE_FLY=true`, `FLY_MODE=live`. Trusted bot connector metadata must mark `secretReady=true` only after app secret and authorized guild setup are verified. Connector choice remains `pending` until selected. These values are operator controls, absent from the public API. There is no general-purpose provisioning endpoint.

Live adapter uses `GET /v1/apps/{app}` to check the exact app identity and organization without listing organization apps. It verifies the private network from that response when present; otherwise it requires the explicit operator network verification described below. It also checks the exact encrypted volume, <=1 Machine, and existing Machine metadata's bot ID. It passes immutable source/hash/version, expected instance ID on update, and the approved expiry to the trusted runner. Any failed live deployment persists an uncertain attempt across control-server restarts and blocks further deploys until operator reconciliation. Ambiguous creation failures must be reconciled by app/bot metadata rather than blind retries. API contracts are mocked in tests; no real Fly response has been observed. Start-state alone does not prove Discord readiness; logs and approved live messages are required before claiming success.

Exec log contract was verified from Fly's official Go client `MachineExecRequest` (`cmd`, `timeout`; response `exit_code`, `stdout`) and `/exec` implementation: https://github.com/superfly/fly-go/blob/main/machine_types.go and https://github.com/superfly/fly-go/blob/main/flaps/flaps_machines.go .

Fly references used: https://fly.io/docs/machines/api/apps-resource/ , https://fly.io/docs/machines/api/machines-resource/ , https://fly.io/docs/machines/api/volumes-resource/ , https://fly.io/docs/networking/private-networking/ .

## App-scoped Fly credential and network verification

Create the dedicated app on its unique custom `bot-…` network before generating an app-scoped deploy token. The network is chosen at app creation; Fly documents that it cannot later be changed. The user can create/revoke an app token from that app's **Tokens** dashboard page or, after separately approved CLI installation and user login, use `fly tokens create deploy --app APPROVED_APP --name "camel-bots-test" --expiry 2h`. Choose an expiry covering only the approved test; do not copy a personal auth token into the server. See https://fly.io/docs/security/tokens/ . Official CLI installation, user-operated login, identity/org/app metadata checks and empty app creation are now complete under Miguel's specific approval. This task has not generated a deploy token or transmitted Discord credentials.

The adapter requests only the bound app's details, volumes and Machines, then that app's Machine create/update/wait/status/stop/exec endpoints. It never falls back to an organization-wide listing or wider credential on 401/403/404. Actual deploy-token access to these endpoints still needs provider verification.

Fly's exact-app API reference documents `id`, `name` and `organization.slug` but omits `network` in its example. Its official Go client's `App` type includes `network`; the custom-network guide nevertheless says network names are available only through the organization app list. Therefore the adapter **fails closed** if the exact-app response has no network and the trusted binding has no recent operator record. A returned wrong/default network always fails, including when an operator record exists. Sources: https://fly.io/docs/machines/api/apps-resource/ , https://github.com/superfly/fly-go/blob/main/flaps/flaps_apps.go , https://fly.io/docs/networking/custom-private-networks/ .

If exact-app details omit network, the trusted operator must separately observe the specific app's network using the documented organization listing under their own authorized setup access. Record the actual app ID, app name, org slug, network, internal bot UUID, bot owner and UTC observation time in that bot's ignored operator binding:

```json
"networkVerification": {
  "source": "operator-app-list",
  "appId": "ACTUAL_FLY_APP_ID",
  "app": "approved-app-name",
  "org": "approved-org-slug",
  "network": "bot-unique-approved-name",
  "botId": "INTERNAL_BOT_UUID",
  "owner": "ACTUAL_BOT_OWNER",
  "verifiedAt": "ACTUAL_ISO_UTC_OBSERVATION_TIME"
}
```

This is an explicit **operator attestation**, not a fresh provider network check or cryptographic evidence. Never populate it from an assumed network name or a browser/bot request. The record expires after 24 hours, rejects future timestamps, is pinned to the provider's current app ID (so reusing an app name cannot reuse the record), and must match the exact org/app/network/bot/owner. Refresh it after any app recreation and keep each bot's app and network unique. The application token does not need the operator's app-list permission. Current bindings remain unconfigured; no attestation has been fabricated.

## Verified dedicated test app and next user handoff

The authenticated CLI verified `miguel@camelai.com`, personal org `personal` (Miguel Salinas, admin). The dashboard label `miguel-salinas-549` is not a usable CLI creation slug. Its failed create returned “organization not found” before provisioning; listing apps under `personal` then returned empty. The subsequently successful create used:

```sh
/Users/miguelsalinas/.fly/bin/flyctl apps create camel-bots-test-20261006-c28b240c --org personal --network bot-camel-test-20261006-c28b240c --json
```

Observed app name and CLI `ID`: `camel-bots-test-20261006-c28b240c`; `InternalNumericID`: `27843440`; org ID: `aaV5JD7y9pVvoTGw31AbKZXeDbIpMloA0`. Authenticated `apps list --org personal --json` subsequently returned exactly this app with `Network=bot-camel-test-20261006-c28b240c` and `Organization.Slug=personal`. Separate read-only `machines list`, `volumes list` and `ips list` each returned `[]`. No public IP/ingress/DNS, image push, Machine or volume was created.

This is genuine operator observation of the custom network, but the CLI's app ID is the name and is **not** being substituted for the exact Machines API's opaque `id`. No `networkVerification` binding has been fabricated: exact app ID, selected internal bot UUID/owner, volume and launch expiry still need to be reconciled before a live binding is configured. The Machines API returns organization slug `miguel-salinas-549` even though the CLI uses `personal`. Use `FLY_ORG=miguel-salinas-549` for exact-app organization checks; the handoff script and local non-secret setting were corrected accordingly.

Miguel can bundle the remaining credential steps in his own Terminal:

```sh
cd /Users/miguelsalinas/Documents/Codex/2026-10-05/task-3/camel-bots
node --import tsx scripts/secure-fly-handoff.ts
```

The script describes its exact destination and asks him to type **CREATE AND IMPORT**. That user action creates only a two-hour app-scoped deploy token for this app, captures the CLI's JSON token output privately, saves `FLY_API_TOKEN` plus canonical `FLY_ORG` to mode-600 ignored `.env.local`, and stages only `DISCORD_TOKEN`/the authorized guild on the exact app using `flyctl secrets import --app … --stage` via stdin and the new app-scoped token in the child environment. Credential values are absent from command arguments, logs and chat. It does not copy the saved CLI login token, enable live mode, create a Machine/volume or start the two-hour test. Do not run it through assistant tools without separate credential-action authorization.

The CLI token JSON contract (`{"token": …}`) was verified against the installed commit's official source: https://github.com/superfly/flyctl/blob/ca63052e2526df073e9a1a4ad57bcbe5892f0543/internal/command/tokens/create.go . Installed `secrets import --help` confirms stdin `NAME=VALUE` pairs and `--stage` skips deployment. The script refuses existing Fly credentials to avoid creating duplicate tokens; if token storage succeeded but secret staging failed, user-run `node --import tsx scripts/secure-fly-handoff.ts --import-only` resumes staging without minting another token. No actual credential action has been performed by this task. After user completion, check presence only first, then obtain specific permission for app-scoped authenticated verification/use and arrange the image, 1 GB encrypted volume, exact test expiry and deletion before starting one private 256 MB Machine.

## Actual private live test — 2026-10-06 UTC

Sanitized evidence: [live-test-20261006.json](evidence/live-test-20261006.json). One real camelRun build completed in tenant `miguel` (GitHub login `Vercantez`) with a $0.25 requested run limit. Generated source passed contract tests and two sequential counter simulations. The trusted runner was built with explicit linux/amd64 targeting and an x64 build assertion, then pushed as `registry.fly.io/camel-bots-test-20261006-c28b240c@sha256:5ed5d033025ba0e51c23c3c4524aa386272dbeb249595a76963939b28ae8c322`.

The exact Machines API app ID is `zgrlqnxpdxy71vd4`, with the expected unique network and API org `miguel-salinas-549`. One encrypted 1 GB `iad` volume (`vol_vp27jme1kxl5dpw4`) and one 256 MB private Machine (`83d1d90fe39de8`) were created. Resource start: 00:37:10 UTC; watchdog deadline: 00:57:10 UTC. There was no public ingress/DNS or extra Machine/volume. Discord Gateway readiness was verified. Two labelled synthetic mention inputs produced two actual replies in the authorized guild/channel; the persisted counter reached 2 across two stop/start cycles. A natural human-originated inbound mention was **not** verified. Message count: **2/5**; no further messages are required for this test.

Teardown requested at 00:43 UTC. At 01:07:29 UTC, provider reads confirmed zero Machines, test volume `vol_vp27jme1kxl5dpw4` in `pending_destroy` with no attached Machine, automatic backups disabled and zero snapshots. Fly explicitly documents that volumes in `pending_destroy` do not accrue charges: https://docs.fly.io/about/billing#volume-billing . Its volume guide says deleted-volume IDs can remain retrievable for 24 hours, with snapshot retention handled separately: https://docs.fly.io/volumes/volume-manage#restore-a-deleted-volume . Thus paid Machine/volume teardown is confirmed under documented provider semantics; the retained record is not an active billing cleanup failure. Physical erasure has not been verified. Do not repeatedly DELETE or restore this test volume merely to remove its record.

The empty app, pushed image and generated builder agent remain. No extra test messages or new resources were created during verification. A natural human-originated inbound mention remains untested. The final provider invoice/actual monetary charge has not been verified. The safe read-only follow-up command, if specifically needed for retained-record inspection, is `node --import tsx /tmp/camel-live-control.mjs verify-deleted` from this repo; indefinite deletion polling is unnecessary.
