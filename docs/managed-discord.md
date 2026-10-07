# Managed Discord capabilities

This implementation adds an **opt-in trusted adapter**, not a new live installation. The existing public launch continues with its approved one-channel mention contract until approved identity/installation authorities and a separate-process bridge are configured and a newly tested sandbox image is pinned. The local control app and UI now mount through the injected `createDiscordPlatform` factory; current production configuration leaves the new features unavailable. No credentials, Discord grants, registrations, profiles or cloud resources were changed during implementation.

## Implemented behavior

- Up to four independently authorized server bindings per project, each with up to 16 server text channels. One binding per project/server; channel selection is authorized together. Installation verification must establish the authenticated owner’s server authority, the selected application’s installation and actual bot channel permissions. A server-issued proof lasts at most 60 seconds, is bound to owner/project/identity generation, and is consumed once in SQLite. Without an explicit ongoing policy, the binding expires at the verifier’s separate installation-authorization deadline and requires new verification. With a reviewed private ongoing policy, the trusted binding transaction persists a separately scoped installation grant and sets binding expiry to null (authorized until disconnected); initial human proof remains short-lived and is never renewed by a hosting allowance.
- One default mention handler per application/server/channel. Other projects sharing a channel can use their human-readable alias (`@bot /helper`); old bindings retain the explicit `p-<project hash>` selector immediately after the bot mention. Ambiguous or unknown selectors do not fan out. The default binding cannot silently displace another project.
- Stable `authorId` alongside the display name. Generated code receives a normalized v2 message or command event. IDs are strings; interaction tokens, raw Discord objects, vault refs and user grants never enter events.
- Optional bounded slash manifest in `bot.json`, with string/integer/number/boolean/user/channel/role options. The active immutable source hash and parsed source manifest authorize registration. Shared projects own a guild root `/alias` (or the legacy `/camel-<project hash>`) with local subcommands; BYOB identities plan individual top-level commands. SQLite uniquely admits application/guild/root. Registration fetches first and refuses an existing command ID it cannot prove it owns; it never bulk-sets an application’s commands. Uncertain registration requires reconciliation.
- Trusted defer before Worker execution, then edit of the original response and optional followup. Public/ephemeral visibility comes from the release manifest, never a generated action. A completed no-action command receives the fixed “Command completed.” response. Ack admission has a 2.5-second safety deadline; response leases expire after 14 minutes. Discord documents the outer [3-second acknowledgement and 15-minute interaction-token limits](https://docs.discord.com/developers/interactions/receiving-and-responding).
- At most two generated responses, 1,900 text characters, two bounded embeds, five embed fields, 6,000 UTF-8 bytes per response and 12,000 total output bytes. EmbedLinks is checked freshly for embeds; ViewChannel and SendMessages are checked for every response. Allowed mentions are always empty. URLs/images/attachments/custom payloads are not admitted. Gateway message sends receive distinct enforced nonces per action.
- Durable invocation/effect intent, completed-event deduplication, conflicting-ID rejection and no automatic resend after an uncertain effect or process restart. Per project: 20 events and 30 effects per minute, persisted through restart. Defers count as effects. Registry limits: 160 retained bindings/command records, 10,000 binding proofs and 10,000 invocation receipts; existing broker SQLite/filesystem limits remain in force. Retention needs explicit operator review when bounds are reached.
- Every admission and effect checks the current identity credential generation, binding expiry or current ongoing installation grant, active release and project deletion fence. Deletion fences routing synchronously before waiting for the Worker/queue to stop. Rotation/revocation invalidates old transports and old proofs. A request already handed to Discord cannot be recalled; no later effect is admitted. Revoked bindings/command records remain for audit and owned-command cleanup; deletion does not delete a shared identity or another project’s commands.

Buttons, BYOB DMs, reactions, member joins and opted-in nonmention messages now have typed, gated adapters; see [aliases and event stages](discord-events.md) for limits and UI integration. Privileged join/nonmention intents remain unavailable without trusted Discord approval and a connected intent. Modals, scheduled triggers and arbitrary Gateway events remain rejected by the v2 schema. Command unregister/reconciliation after deletion remains an integration/operator task; retained records identify ownership, while revoked routes reject invocations immediately. Failures after defer retain an uncertain receipt and do not automatically send a second response.

## Identity contract and authority callbacks

`server/bot-identity.ts` belongs to the BYOB session. Canonical `DiscordIdentity` uses `credentialGeneration`; `routingIdentity(identity)` explicitly drops owner and secretRef. The identity resolver must authorize a BYOB identity against the authenticated project owner, or select the configured platform-managed identity. Client-supplied application/owner/identity IDs never prove authority.

`DiscordRouting` takes the existing trusted broker `DatabaseSync` and a `RoutingAuthority`:

- `projectActive(scope)`: owned hosting admission and deletion state.
- `releaseHash(scope)` / `releaseManifest(scope)`: currently started immutable release.
- `identity(scope, identityId)`: an authorized current `RoutingIdentity` projection; return `ready` only for the verified installed identity.
- `verifyInstallation(scope, identity, guildId, channelIds)`: server-verified Current User/guild authorization plus actual installation and per-channel bot permission checks. Return only validated channel IDs, guild-text type, effective permissions and a finite authorization expiry. Checking the bot’s ability to send alone does not prove the human’s right to install it.
- `installationCreated(binding)` / `installationGranted(binding)` / `installationRevoked(binding)` / `installationFenced(scope)`: optional trusted ongoing-grant adapters. Issuance belongs only inside the trusted binding transaction after fresh human and SDK checks; admission compares the entire current routing identity to the frozen policy. Missing adapters cannot authorize a null-expiry binding. Grants remain scoped to exact owner/project, guild, channels, alias and opt-ins. Removal/disconnect/deletion revokes durably, and each policy ID is consumed once. The private config defaults to no ongoing policies. Human permission loss requires the explicitly reviewed manual disconnect/policy-removal procedure; SDK permission checks remain fresh for every effect and reconnect. See [ongoing policy scope](discord-events.md) and [the unactivated proposal](ongoing-slash-policy-preview.json).
- `channelPermissions(identity, guildId, channelId)`: fresh trusted permission read before a response. Recheck the identity generation after any network read; the registry also fences after the callback.

All callbacks are server/runtime adapters. Generated Workers can call none of them, cannot choose a scope/destination, and have no Gateway/REST/vault authority. The synchronous SQL capability and pinned workerd/gVisor isolation remain unchanged.

## Integrator wiring

Construct one response lifecycle service for the broker’s registry, after the broker has exclusive registry ownership. Example (the named provider callbacks must be supplied by the integration owner):

```ts
const routing = new DiscordRouting(broker.db, {
  projectActive: (scope) => broker.capabilityProjectActive(scope),
  releaseHash: (scope) => broker.capabilityRelease(scope)?.hash ?? null,
  releaseManifest: (scope) => broker.capabilityRelease(scope)?.manifest,
  identity: (scope, id) =>
    routingIdentity(resolveAuthorizedIdentity(scope, id)),
  verifyInstallation: verifyAuthorizedInstallation,
  channelPermissions: readCurrentBotChannelPermissions,
});
broker.setDiscordRouting(routing);
const actions = new DiscordActions(routing);
const capability = {
  routing,
  actions,
  identity: routingIdentity(verifiedRuntimeIdentity),
  execute: (scope, event) => broker.dispatchCapability(scope, event),
};
// The existing platform owns credential resolution/client login. Fifth optional
// argument opts in; legacy v1 remains the default. BYOB may instead attach the
// same adapter to the generation-bound Client supplied by its runtime factory.
await connectGateway(
  broker,
  privateCredential,
  undefined,
  applicationId,
  capability,
);
```

`attachCapabilityGateway` accepts an already authenticated `Client` and an availability callback. Client application/bot IDs must match the verified runtime identity. BYOB transport factories must preserve the exact credential generation and recheck current identity before effects; this adapter’s registry fences those effects as well. A disconnected transport sets availability false, and stopping it detaches both handlers.

`registerGuildCommands(client, routing, scope, bindingId, digest, runtimeIdentity)` is separate from Gateway startup. Pass the exact identity projection captured when this Client started, not a newly resolved generation for an old Client. The adapter snapshots it and checks it against the binding immediately before registration and again after the command read. Gateway adapters likewise snapshot their identity lease. Registration acts only on an admitted active release plan, one owned guild command at a time. [Discord command names are unique per application/type/scope](https://docs.discord.com/developers/interactions/application-commands); generated namespaces plus persisted ownership avoid accidental upserts into another project’s command.

`registerDiscordBindingRoutes(app, dependencies)` exports modular GET/proof/bind/disconnect endpoints under `/api/bots/:projectId/discord-bindings`. Its dependencies must use the existing exact session/ownership and origin/CSRF checks; proof requests select identity from the trusted project record, not their body. `verifyInstallation` must complete fresh user/guild authorization, not trust callback hints or browser permission strings. `ManagedBindings` exports the corresponding controlled UI, mounted by `DiscordConnections` in the actual app using server-returned feature flags. Existing v1 enrollment/OAuth navigation remains intact. The injectable metadata/proof bridge and deployment limits are described in [BYOB integration](byob-identities.md#local-app-integration-and-deployment-boundary). The browser sends channel selection only.

The existing hosting allowance still admits the project’s bounded storage slot. Additional guilds/channels are independently verified by the capability registry; they do not enlarge runner quotas, expose the tenant volume or allow cross-project state access. Legacy v1 control/relay/rehearsal schemas remain explicit, and v2 effects never enter the legacy channel outbox. The generator instructions describe both response formats and require v1 rehearsal compatibility.

## Validation and remaining integration work

Final local `npm run check`: **158 passed, 0 failed, 1 Linux-only skip**, followed by **3 passed browser tests**. Formatting, TypeScript and Vite production build passed. The 158 include 18 feature tests, including the new mobile Chromium component fixture. These are synthetic Discord transports and actual local native Worker persistence checks; no live Discord or Linux gVisor feature run is claimed.

Feature tests exercise single-use/tampered/expired proofs, ownership/CSRF, multichannel/multiguild restart persistence, namespace conflicts, release/command tampering, installation/member/EmbedLinks checks, stable IDs, actual discord.js parsing, duplicate races, durable rates, ack/lease deadlines, generation changes, uncertain sends, deletion during Worker/permission/registration awaits and mobile UI selection/disconnection.

Native runtime tests execute generated fixtures only in the repository’s restricted workerd sandbox on Mac (gVisor on Linux when enabled). They require the same stable user’s persisted SQL counter to advance **1 → 2** across invocations and broker restarts, and a different user to remain at 1. Broker receipt counts and an empty legacy outbox are asserted directly. Response getters/toJSON hooks, forged channel fields and oversized payloads are rejected.

The opt-in resolver, authenticated human guild authorization, root-owned registry/vault, restricted socket, service factories and app components are now wired; see [trusted service composition](discord-platform-service.md). The updated image has been validated under real Linux gVisor in an isolated checkout; evidence is recorded in the external validation bundle. Public services remain stopped and fenced. Reviewed configuration/key deployment, live consent/install/command effects and public activation still require explicit authorization. No new live permissions or credentials were inferred.

Server and channel selection uses named pickers rather than channel URLs. Load
Discord servers with the existing `identify guilds` OAuth flow; only owned
servers or servers with Manage Server/Administrator permission appear. The web
keeps names and IDs in memory for at most five minutes, scoped to the original
session and project, and discards the OAuth grant. Restart, logout or expiry
requires authorization again. Directory listing grants no hosting or routing.

The trusted runner lists text channels through the selected bot's current
transport, including only channels with View Channel and Send Messages. It
rechecks identity generation and deletion fences after asynchronous reads.
Hosting enrollment uses the platform identity before a project has a hosting
slot. A server without the platform bot offers an explicit installation flow
with the existing 3072 permissions; the user completes Discord consent. It
allocates no hosting slot until a real channel is selected and connected.
Existing enrollment, fresh binding proofs and deployment checks still apply.
