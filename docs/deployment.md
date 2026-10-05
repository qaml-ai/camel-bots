# Deployment handoff — nothing provisioned yet

Read-only capability check on this Mac: Fly CLI absent; `FLY_API_TOKEN` unset; no `.fly` directory; no authenticated Fly account can be established. `CAMELAI_API_KEY` unset, no project env credential file, saved camelRun CLI directory empty. Docker Engine 29.3.1 exists. An authenticated camelRun connector can read current docs, but its grant is not an app API key. Do not read arbitrary credential stores to manufacture access.

Current local runner image was built from the trusted lockfile. No public deployment, live Discord message, auth grant, repo push, or DNS change was made. `bots.camelai.com` remains pending approval; source-thread checks found it inherits an old wildcard ALB, so an explicit override is necessary if selected. This project does not use Sites or the previous AWS prototype's approval.

## Smallest first live approval bundle

Request approval for a **two-hour private end-to-end test**, US$1 total Fly cap (excluding separately approved model credit), one owner bot and one authorized test guild:

1. One Fly organization/account, chosen by Miguel; user performs any account creation/legal/billing/auth prompts. Existing access must be granted specifically to this application. No payment setup is currently authorized.
2. One per-bot Fly app on a unique custom private network; one shared-cpu-1x 256 MB Machine in `iad`; one encrypted 1 GB volume in the same region; no public runner service/IP; one trusted image in Fly registry. Image push and paid app/volume/Machine creation require this approval.
3. Private control server can remain on this Mac initially, so domain and public hosting are unnecessary for the first bot test. A later web deployment needs one separate control Machine (recommend 512 MB) + 1 GB encrypted control volume, TLS, >=12-character owner password, and the approved domain/DNS record. No default wildcard replacement or public exposure without approval.
4. Discord identity choice and explicit authorized guild. The user creates/selects the application and enters existing/new bot token through the secure provider/terminal flow; no token in chat. Add only server-side app secrets `DISCORD_TOKEN` and `DISCORD_GUILD_ID`. Request Guilds + GuildMessages; install with View Channel/Send Messages; no Administrator/Message Content intent for the mention slice. Approve at most a few clearly identified live test replies.
5. Server-side camelRun key approval/handoff. Following the installed setup skill, the user adds the API key privately to `.env.local`, never here. Approve at most four build attempts with $0.25 requested/run budget ($1 requested model ceiling), subject to runtime overhead/storage fees. No card verification or key creation has been performed.
6. Configure one bot binding and its expiry only after resources/identity are verified. Stop runtime automatically at two hours, and request/perform specifically approved teardown of test Machine/app/volume/image afterward. Volume deletion destroys bot data; back it up first if it matters. A stopped Machine/volume still incurs storage costs. Confirm teardown by resource IDs.

Indicative pricing checked in Fly's current official documentation: 256 MB always-on worker $2.19/30 days in low-cost US regions, 1 GB volume $0.15/month; roughly $2.34/bot/month before egress and snapshots. A 512 MB control Machine is $3.69/month plus its 1 GB volume ($0.15), giving roughly $6.18/month for one bot + controller before other charges. Two-hour bot compute+volume is roughly $0.0065, but allow US$1 for storage/network/build effects. Region/account-specific pricing must be checked at provisioning. These are estimates, not a quote or hard provider billing cap. See https://fly.io/docs/about/pricing/ .

## Secure user actions after approval

- camelRun: open https://run.camelai.com/console/tokens and complete approved key setup yourself; put `CAMELAI_API_KEY` in this repo's ignored `.env.local` using your editor. Do not send it in chat. Installed skill `node_modules/@camelai/run/docs/SKILL.md` says: “If there is no key, stop and tell the user…”; the live-run verification is waiting on this credential. Independent local work was explicitly authorized to continue.
- Fly: sign in using the official dashboard/CLI yourself. If needed, approve installation of official flyctl separately. Put approved server-scoped access in ignored environment configuration. Do not expose account/org management credentials to any runner.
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

Live adapter checks current organization app listing for the exact private network, exact encrypted volume, <=1 Machine, and existing Machine metadata's bot ID. It passes immutable source/hash/version, expected instance ID on update, and the approved expiry to the trusted runner. Any failed live deployment persists an uncertain attempt across control-server restarts and blocks further deploys until operator reconciliation. Ambiguous creation failures must be reconciled by app/bot metadata rather than blind retries. API contracts are mocked in tests; no real Fly response has been observed. Start-state alone does not prove Discord readiness; logs and approved live messages are required before claiming success.

Exec log contract was verified from Fly's official Go client `MachineExecRequest` (`cmd`, `timeout`; response `exit_code`, `stdout`) and `/exec` implementation: https://github.com/superfly/fly-go/blob/main/machine_types.go and https://github.com/superfly/fly-go/blob/main/flaps/flaps_machines.go .

Fly references used: https://fly.io/docs/machines/api/apps-resource/ , https://fly.io/docs/machines/api/machines-resource/ , https://fly.io/docs/machines/api/volumes-resource/ , https://fly.io/docs/networking/private-networking/ .
