# Discord aliases and event stages

This implementation is local and requires integration before rollout. No Discord commands were registered, no privileged intents were enabled, and no live messages were posted during development.

## Stage 1: aliases and command routing

An optional binding `alias` accepts 2–24 lowercase ASCII letters, digits and hyphens, starting with a letter. Reserved names are rejected. Active aliases are unique per shared application's guild, even when bindings use different channels. Alias and event selections are captured in the existing short-lived, single-use installation proof; ownership, generation, permission and expiry checks still apply at bind.

For example, `@SharedBot /helper hello` selects the `helper` project. A known plain alias (`@SharedBot helper hello`) also selects it. An unknown explicit `/alias` fails closed. Ordinary text after a mention retains the existing single-default-route behavior. Existing `p-<hash>` selectors remain valid for bindings without aliases; no existing binding is renamed automatically. Shared slash commands use `/helper count` when an alias is configured, retaining `/camel-<hash> count` for old bindings.

Private BYOB identities plan individual guild commands such as `/count amount:2`. Plans retain `topLevel` and an owned `commandIds` map. Registration fetches each guild command before any create/edit, refuses foreign IDs, never bulk sets or globally overwrites commands, and persists each completed command ID before proceeding to the next. Partial failures retain an uncertain plan and known owned IDs. Removed names are not automatically deleted; their IDs stay reserved for explicit reconciliation. Old grouped BYOB records remain readable, but replanning opts into top-level commands and does not delete the old root. No gateway startup registers commands.

## Stage 2: five typed events

All subscriptions default to false and require explicit opt-in when authorizing a binding. Responses remain bounded `reply`/`followup` proposals targeting only the incoming capability; generated code cannot choose another channel, user, bot or REST operation. The version-2 event envelope carries the immutable release and binding generation, never a raw Discord object or token.

| Subscription              | Event kind                           | Admission and response                                                                                                                                                                                       |
| ------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Buttons                   | `discord.button`                     | Only IDs minted from an authorized response, original user/guild/channel, current binding/release, 15-minute expiry. Defer privately, then reply/followup.                                                   |
| Member joins              | `discord.member-join`                | Requires trusted Guild Members approval plus connected intent. Fanout only to subscribed bindings in that guild; each uses its first authorized delivery channel.                                            |
| Direct messages           | `discord.dm`                         | BYOB only, connected Direct Messages intent, exactly one subscribed project across that identity. Reply only to the incoming DM channel, rechecking its recipient. Shared bot DMs are unavailable initially. |
| Reactions                 | `discord.reaction`                   | New add events on cached guild-text messages, connected Guild Message Reactions intent, exactly one subscribed binding for the channel. Replies use that authorized channel.                                 |
| Messages without mentions | `discord.message`, `mentioned:false` | Requires trusted Message Content approval plus connected intent. Exactly one opted-in binding for the channel; overlapping subscriptions are rejected at bind.                                               |

Generated responses can add up to five buttons with `{key,label}`. The platform mints opaque custom IDs and stores the user/channel/binding/release claim; source cannot supply custom IDs, URLs or custom Discord payloads. Button clicks expose the logical `button` key and platform `componentId`. Component claims are bounded and expired claims are purged when creating new buttons.

Joins use an occurrence ID derived from event kind, identity, binding, guild, member and Discord's join timestamp. Reactions use event kind, identity, binding, message, actor, emoji and add operation. These `e-<hash>` IDs avoid collisions with existing message/interaction receipts in tenant storage. Initial reaction semantics process each message/actor/emoji add tuple once during receipt retention; removing and adding the same reaction again is suppressed. Reaction removals, uncached/partial reactions, modals and scheduled events are excluded from this initial stage.

Existing message/command invocation receipt keys and message send nonces are preserved. New action receipts include the event kind and binding, allowing opt-in joins to fan out without invoking a tenant twice. Duplicate, in-progress or uncertain work never automatically replays. Generation, deletion, subscription availability and release checks run again before effects, including after permission or Worker awaits.

## Stage 3: capabilities and UI integration

The trusted runtime detects the intents on the currently connected client. BYOB clients request the nonprivileged Direct Messages and Guild Message Reactions intents and partial DM channels; the shared Gateway requests Guild Message Reactions. Binding subscriptions still default off. No Guild Members or Message Content intent is added by this change. `privilegedEventApproval(identity)` is a trusted runtime callback that defaults to no approval; it cannot be granted by a browser, binding request, model or persisted subscription. Both approval and a connected privileged intent are necessary. Discord's [Gateway intent documentation](https://docs.discord.com/developers/events/gateway#gateway-intents) describes the approval requirements.

`binding.list` returns selected-identity `capabilities` even when no bindings exist. Each capability includes `{available,reason}`. Binding views also return `alias`, `events`, `capabilities` and optional `topLevelCommands`; stale or unavailable bindings show an unavailable capability view and retain `usable:false`.

`web/DiscordEventSettings.tsx` is an independently tested component. The integration owner should render it inside the authorized connection flow, pass the selected identity kind and `binding.list.capabilities`, and forward its alias/subscription selection into the existing `/discord-bindings/proof` payload. An empty alias should be omitted from the request. Do not pass any approval fields. Update the current `ManagedBindings` unavailable-events sentence and slash display to use `topLevelCommands` for BYOB. `web/main.tsx`, `server/app.ts` and global styles are deliberately unchanged; this component has not been mounted into production UI by this worker.

## Shutdown and verification

`attachCapabilityGateway` returns a callable detach with `drain()`. Detach stops admission synchronously; drain awaits its bounded admitted task set. Legacy gateway shutdown awaits admitted dispatches, the active drain, and capability tasks before destroying the client. Identity/runtime shutdown waits for capability tasks after generation fencing before destruction. Already-started external sends must settle while registry databases remain open; uncertain effects do not retry. These changes compose with the durability worker's broker/service shutdown coordinator.

Regression coverage includes alias collisions and persistence, cross-tenant access, expired proofs, stale generations/releases, privileged approval vs missing intent, shared-DM rejection, ambiguous private routes, join fanout, typed SDK projections, button expiry/user/channel claims, partial BYOB registration, persistent deduplication, native Worker proposal validation, hostile regex/getter mutations, and admission/drain ordering. Tests use synthetic Discord transports; native generated code runs only in the restricted local Worker sandbox. Linux gVisor and live Discord behavior still require separate approved validation.

The integration owner should also update the scoped builder instructions in `server/builder.ts`: permit response `buttons:[{key,label}]`, describe the five event projections above, use reply/followup ordering for button interactions, and distinguish shared alias roots from BYOB top-level command names. Keep token, arbitrary destination, raw REST, async handler, modal and privileged-grant prohibitions. Existing instruction text still says buttons are unavailable; that shared builder hunk is left to the integration owner to compose with the parallel builder/plugin work.

## Trusted intent composition and restart

Approved managed clients request Guilds, GuildMessages, and the nonprivileged
GuildMessageReactions intent. Approved private clients also request DirectMessages
and Channel partials. The service's injected Client uses the same intent helper,
so it cannot silently override the reaction adapter's defaults.

Private runner approval may optionally contain `privilegedIntents` (default `[]`).
Each reviewed entry must specify exact `identityId`, `applicationId`, and
`credentialGeneration`, `discordApproved: true`, `operatorApproved: true`, an
opaque `review:...` evidence reference, an ISO `expiresAt`, and the separately
approved `guildMembers`/`messageContent` booleans. Invalid, duplicate, expired,
wrong-application, wrong-identity, and stale-generation entries fail closed or
confer no authority. Evidence references contain no credentials. Browser and
BYOB connect bodies cannot provide this trusted field.

Both managed service composition and BYOB Client construction request privileged
bits only from this private reviewed authority. Capability status additionally
requires the actual connected intent bits; config approval alone never enables
an event. Expiry/revocation disables event admission even if a Client still has
those bits. Old config remains valid with both privileged intents off. Changing
an approval is an explicit operator migration/activation task; this local change
does not set either Discord developer-portal toggle or grant an application any
privileged permission. Already connected Clients need reviewed restart/rotation
to request newly approved bits. Slash command registration requires neither bit.

On trusted runner startup, only already-selected, durably ready BYOB identities
with a current usable project binding regain a Gateway transport. Revoked,
uncertain, deleted-project, stale-generation and expired-binding identities are
not revived. SDK authentication still checks the captured application/user and
current durable generation. Failed startup remains available for human readiness
and reauthorization; it does not mark a transport ready.

Ongoing installations are an explicit private policy, defaulting to off
(`ongoingInstallations: []`). Initial enrollment still consumes fresh human
Current User/Manage Server authorization valid for at most five minutes, a
one-use server binding proof, and fresh SDK installation/channel permission
checks. OAuth provider tokens are discarded; an ongoing hosting allowance never
renews or substitutes for human proof. The old 300-second binding setting remains
a compatibility default for bindings without an approved ongoing policy.

An approved ongoing policy creates a durable grant in the same trusted SQLite
transaction that consumes the initial proof and inserts the binding. Its binding
has `expiresAt: null`, meaning authorized until disconnected, independently of
source publication or restart. The grant pins owner/project, complete identity
(including bot user ID and credential generation), guild, exact channels, alias,
default routing and event opt-ins. Disconnect, project deletion, policy removal,
identity rotation or scope mismatch fences admission; consumed policies cannot
silently create another grant. Reconnect checks each installation separately,
so permission loss in one tenant does not disable another tenant's shared Client.
SDK installation and channel permissions are read freshly before effects; failed
checks deny that binding. Readiness checks drain before the registry closes.

Human permission revocation uses the explicitly reviewed
`manual-revoke-or-policy-remove` policy: the owner/operator must disconnect or
remove the private policy if the original human loses Manage Server permission.
The discarded OAuth token cannot establish ongoing human permissions. Bot
uninstallation and channel permission loss are checked through the SDK. See
[the frozen proposal](ongoing-slash-policy-preview.json) for one-time activation
scope; it is review data and has performed no external action. No privileged
intent is requested by this slash-only proposal.

The exact `8136e0d` native assets are independently exercised in
`tests/discord-slash-native-compatibility.test.ts`: existing v2 slash inputs and
plain replies are compatible, while the old validator rejects button proposals.
This local fixture is not proof of the production image's embedded asset bytes.
The approved deployment owner must verify the pinned image and asset provenance;
buttons need the updated native validator and its own image verification.
