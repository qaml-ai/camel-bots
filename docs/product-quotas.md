# Product quotas and internal testing

The four-build, eight-global-build, twenty-operation and two-project limits were pilot controls for a deliberately small reviewed inference allowance and staged public rollout. They were not requirements of Discord, workerd or gVisor. Counting builds both as model reservations and generic operations created overlapping blocks, including failed preflight attempts consuming product operations. Historical source and deployment documents describe those approvals; they are not suitable defaults for a full public service.

This implementation separates product entitlements, monetary authorization and resource/security protections. It is local until the exact code rollout and trusted configuration change are approved. Existing production approvals keep the legacy behavior when `productQuotas` is absent. Adding this optional block to the private launch approval opts into the new policy:

```json
{
  "productQuotas": {
    "schemaVersion": 1,
    "defaultTier": "standard",
    "internalTesterEnabled": true
  }
}
```

| Product entitlement                                                    | Standard public account | Internal tester           |
| ---------------------------------------------------------------------- | ----------------------- | ------------------------- |
| Coding builds per UTC calendar day                                     | 100                     | Exempt                    |
| Build/source/test/publish/stop/connect operations per UTC calendar day | 1,000                   | Exempt                    |
| Private draft projects per account                                     | 10                      | Exempt from account quota |
| Shared daily product build/operation counter                           | None                    | None                      |

These are upper bounds, not a promise that the current financial or physical capacity funds that many runs. The same shared monthly allowance applies to everyone. Global persistent capacity remains bounded at 1,000 admitted accounts and 1,000 draft projects under the new policy. Hosted bots still require one of the existing ten real storage slots; tester status does not manufacture a slot or allow unbounded stored data. Legacy `inference.accountRunsPerDay=4` and `globalRunsPerDay=8` stay accepted for compatibility but govern only legacy policy; under the new policy, the selected product tier supplies the daily build limit. All callers use the same Store/BuilderActions path, including app, remote MCP and native WebMCP.

## Internal tester assignment

The account owner comes from the verified Discord OAuth callback, not a username, email, browser flag or MCP argument. The app's `accounts` admission row and existing owned project establish the assignment target. Current OAuth code deliberately discards raw Discord user ID/profile and OAuth tokens after deriving the stable hashed owner. The operator must review the exact admitted owner and its project; never choose an arbitrary owner from a display name.

A separate root-owned mode-0600 `/etc/camel-bots/tester-quota-approval.json` authorizes an assignment or revocation. Its strict schema requires `approved:true`, a unique `operationId`, current `expectedRevision`, exact `owner` and `projectId`, `action:assign|revoke`, `tier:internal-tester`, current `startsAt`/`expiresAt` with at most thirty days' duration, and an explicit `approvalReference`. A production assignment changes persistent account entitlement and requires specific user approval. No real account is assigned by installation, startup, fixtures or this document.

On the approved host, the root operator runs these commands from `/opt/camel-bots`:

```sh
node --import tsx scripts/assign-product-tier.ts inspect /etc/camel-bots/tester-quota-approval.json
node --import tsx scripts/assign-product-tier.ts apply /etc/camel-bots/tester-quota-approval.json
```

The command requires Linux/root, checks the exact private approval file and web database ownership, and drops to `camel-web` UID/GID before SQLite access to preserve WAL/SHM ownership. `inspect` opens SQLite read-only. `apply` rechecks account/project proof and approval validity in an immediate transaction; append-only assignment audit bounds remain. Operation replay cannot reapply an old assignment, changed replay input is rejected, and revision checking fences an approval made before a later assignment/revocation. Revocation is a fresh approved `action:revoke` with the next revision.

The server queries current membership and expiry on every quota decision. Turning off `internalTesterEnabled`, expiration or revocation removes the exemption without relying on session renewal. Old sessions and MCP grants acquire no new ownership, command permissions, build/deploy scope or installation rights. There is no app/MCP/WebMCP tier-assignment endpoint. Public request schemas reject admin/tier fields. Tester operations remain counted in persisted daily audit rollups, and model attempts retain their reservation/idempotency records.

Authenticated `GET /api/quota` reports the current account's tier, daily usage and own model usage, plus the shared monthly guard charge. It ignores owner/tier hints and returns no session, provider credential or other account's usage details. Legacy usage predating the new audit tables is recovered from existing public-operation and model-reservation counts.

## Spending is independent

The existing approval remains **$0.25 reserved per run and $10 collectively per UTC calendar month**. There is no automatic increase, daily financial reset, tester financial exemption or ledger wipe. At this allowance, forty unrefunded 25-cent reservations exhaust the shared month, regardless of product tier. The installed SDK still receives `spendLimit:{usd:0.25}`. Its documented behavior stops before the next model request after reaching the threshold; this is not a guaranteed final invoice ceiling. Source-volume/storage and infrastructure charges are separate from model reservations.

Returned SDK `run.usage.costUsd` and optional `subagentCostUsd` are persisted as provider-reported usage, including failed runs and results received before a later cancellation/capture failure. Missing usage is unknown, never zero. Older builds remain unknown until independently reconciled; this implementation does not invent historical cost or contact billing. Provider-reported usage is not a verified invoice. A run's guard charge is the greater of its reserved cents and rounded-up reported cost, so a reported overrun increases future budget checks. Smaller/missing/replayed receipts never lower that charge or refund a reservation. A different run ID cannot replace a receipt. The guard remains transactional and shared across accounts.

## Other enforcement points

| Limit family                                                                                            | Purpose and tester behavior                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity, ownership, CSRF/origin, scoped grants, verified guild/channel installation                    | Authorization; always enforced. Tester status grants no access to another project or Discord server.                                                                                     |
| $0.25 SDK run limit, shared $10/month reservation ledger, unknown outcomes                              | Monetary approval; always enforced, separate from product build count.                                                                                                                   |
| 100 API requests/minute/IP and bounded MCP request rates                                                | Abuse protection; unchanged. Four concurrent control operations and one per bot remain.                                                                                                  |
| Ten hosted slots; private 8 MiB/1,024-inode tenant filesystems                                          | Existing physical host capacity; unchanged. No additional volume, mount or AWS provisioning.                                                                                             |
| Workerd 48 MiB heap, gVisor 128 MiB memory/0.5 CPU/64 processes, bounded event/runtime deadlines        | Hostile-code containment; unchanged.                                                                                                                                                     |
| Denied Worker networking/filesystem/client imports; scoped action and reply limits; Discord rate limits | Isolation and authority; unchanged.                                                                                                                                                      |
| 32 KiB request bodies, bounded source/package/export bytes and output                                   | Memory/output containment; unchanged.                                                                                                                                                    |
| Source object 512 MiB/10,000 objects/10,000 requests per day; 200 export attempts globally, 100/project | Reviewed persistent storage/provider capacity; unchanged. Tester status cannot bypass those ledgers.                                                                                     |
| 200 conversation entries, 30 retained versions, 10,000 operation/input/event receipts, bounded logs     | Existing retention/storage bounds; unchanged. A future archival/compaction design is needed for indefinite use, rather than granting unlimited memory or erasing audit/idempotency data. |
| Five active MCP grants/account, bounded sessions/challenges and short proof lifetimes                   | Credential/session capacity and freshness; unchanged.                                                                                                                                    |
| Migration-copy validation, immutable versions, deletion fences and uncertain deployment/action receipts | Data and effect integrity; unchanged. Code rollback is not data rollback.                                                                                                                |

Public pricing/tiers, larger inference allowance, scalable storage retention and billing reconciliation need their own product and budget decisions. The operator-controlled tester tier solves pilot product blocks without disguising these remaining capacity constraints.
