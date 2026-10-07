# Publish and Discord command reconciliation

The authenticated runner deploy path now activates the immutable, tested code
release and starts a durable command reconciliation task. The response preserves
`deployment.state: started` for code and adds `deployment.commands`:

| State        | Meaning                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------- |
| pending      | Code is active; the runner is reconciling guild commands.                                         |
| ready        | Current usable bindings and owned command records match the active release.                       |
| disabled     | Trusted operator approval does not permit command registration.                                   |
| blocked      | A current installation, human guild authorization, permissions, or release is missing/changed.    |
| uncertain    | Effects may be partial, or a pending task was interrupted. Review receipts; do not retry blindly. |
| not-required | The release has no commands and there are no owned command records requiring cleanup.             |

The object also includes `releaseHash`, `bindings`, and a fixed, public-safe
`reason`. Poll authoritative runner status for completion. Code activation is
not a claim that commands are available. Same-version publish can retry a
blocked or disabled reconciliation after the separate approval/authorization
has been obtained. A pending or uncertain operation is never duplicated by
ordinary publish. A new code version does not clear command uncertainty.

## Effect authority and ownership

Reconciliation uses the active runner release, never a client-supplied command
manifest. Registration must already be enabled in the trusted runner approval.
Every binding must belong to the authenticated owner/project, match the selected
application and credential generation, remain unexpired, and have fresh human
guild authorization. Actual SDK channel permissions are checked before each
effect, with release and transport lease checks after every await.

Managed commands use the binding's human-readable alias as the guild root
(`/dice roll`); the legacy project hash remains the fallback when there is no
alias. BYOB commands are guild-scoped top-level entries (`/roll`, `/stats`).
The SDK fetches the target guild before each effect. Existing names must have
exactly the ID in this project's durable ownership ledger. Foreign names and
missing/renamed owned records fail closed. There is no bulk set or global
command interface. Discord does not offer a conditional create; concurrent
external registrars must be excluded by the operational ownership policy.

Each successful create/update receipt is persisted immediately, including when
the release or credential changes during the SDK await. Such settlement never
authorizes another write. Only after all desired writes succeed are stale
commands individually deleted by proven owned IDs. Deletion receipts remove
that ID from the ledger only after success or an authoritative fetch proving
that exact ID absent. Lost responses preserve uncertain ownership. Replanning,
renewal, restart, and newer releases cannot erase an uncertain command record.
A trusted operator must reconcile unknown effects before further registration;
matching a command name alone is not ownership proof.

Code and Discord REST operations are not an atomic transaction. The public
status records that boundary truthfully. Before the command record becomes
ready, typed command routing refuses it; old records also fail the active
release hash check. Mention handling can continue while commands reconcile.

## Shutdown

Broker draining rejects new publish admission. Platform draining closes command
admission, waits admitted publish tasks and actual SDK callback lifetimes, and
only then allows clients or persistence to close. The managed runner drains
command work before destroying its injected gateway client. A timed-out read
is canceled and cannot later authorize a write. A completed effect can still
persist its receipt during drain. Store closure does not race external effect
settlement.

## Production checkpoint and activation boundary

The authorized deployment owner's read-only metadata at 2026-10-07 21:10:40 UTC
(`task-9/slash-command-metadata/result.json`, SSM receipt `9ab78a33`) established
that the active immutable manifest defined `roll`, `stats`, and `top`, while
`commandsAllowed=false`, `commandsEnabled=false`, usable bindings were zero,
and the command registry/owned-ID count were zero. Definitions were published;
registration was gated and had not occurred. This is not propagation delay.
This local change does not enable that approval, create a binding, register any
live command, deploy, or read credentials.

Before approved activation, preview the exact active release hash, selected
identity/generation, guild and channels, managed alias or BYOB command names,
and each owned ID to update/delete. Obtain the separately authorized trusted
configuration change and a fresh guild installation authorization. No
privileged Gateway intent is required for slash commands.

## Local validation

`tests/discord-publish.test.ts` covers shared alias renewal, BYOB stale cleanup
and empty manifests, unknown create/delete outcomes, late generation changes,
foreign command collisions, cross-tenant receipt denial, lost fresh
permissions, authenticated control/status composition, duplicate publish,
drain admission, and settlement before client/store close. Existing gateway
and identity tests retain transport and generation isolation checks.
