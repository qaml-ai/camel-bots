# Bot configuration

Status: bot-wide settings are in PR #664. The next slice implements owner-only per-server scalar
settings on top of it. Neither PR is a production rollout. Server-manager access and Discord entity
pickers remain proposed. A complete agent-written bot page is the broader interface; see [Bot UI](bot-ui.md).

## Recommended interface

Declare `manifest.config`, a map of stable keys to typed options. Read `ctx.config` synchronously;
its values are a frozen snapshot taken before each event. Changing a value needs no save or release.

```ts
export const manifest = {
  config: {
    enabled: { type: "boolean", label: "Enabled", default: true },
    tone: { type: "select", label: "Tone", default: "friendly",
      choices: [{ label: "Friendly", value: "friendly" }, { label: "Formal", value: "formal" }] },
    greeting: { type: "text", label: "Greeting", default: "Hello!", multiline: true,
      group: "Messages", showIf: { key: "enabled", equals: true } },
    cooldown: { type: "number", label: "Cooldown (seconds)", default: 30, min: 0, max: 3600 },
  },
};
export default {
  message(event, ctx) { if (ctx.config.enabled) return ctx.reply(String(ctx.config.greeting)); },
  configChanged(event, ctx) { ctx.log(`Configuration revision ${event.revision}`); },
};
```

Each option has a required, valid default, label, optional description and group. Start with boolean,
text (single or multiline), finite number with optional min/max, and select with named string choices.
`showIf` compares one other option to one literal; no expressions, remote data, recursive groups or
validation dependencies. Reject missing references, self references and cycles. Hidden options keep
values and remain in `ctx.config`; visibility is presentation, never authorization.

Multi-select, time and duration can follow if needed (string arrays, local HH:mm and milliseconds).
Channel, role and user pickers need server-side membership validation; the existing channel-selection
UI is for bot installation, not a reusable config control. These remain deferred.
Secrets remain in the existing encrypted Secrets section and `ctx.secrets`, never this map or its audit.

## Scope, storage and permissions

Settings remain editable and readable only by the bot owner. Bot-wide values apply in every server
and DM; fields are server settings unless declared `scope: "bot"`, so a bot-wide value is the fallback
an installed server may override. Ownership does not require the owner to be a member of that server.
Server administrators and ordinary members gain no access from this slice. Per-channel and per-user
overrides remain deferred.

Keep a Postgres config row separate from bot versions and SQLite/`ctx.kv`. Store override values with
their declared types and a revision. A save locks the row and the current release, checks the caller's
expected revision and version, validates the complete patch, then commits values, audit and notification
in one transaction. Concurrent/stale saves get a conflict and must reload. Audit records retain actor,
time, release, revision and old/new effective values; bot deletion removes them with the bot.

A live edit enqueues `configChanged` through the existing durable event inbox. It includes old/new
snapshots, changed keys, revision, scope, base revision and the owner's identity. Bot-wide changes have
null guild/channel; a server change names its guild and has a null channel. Its `ctx.config`
is the notification's new snapshot, even if another edit happened meanwhile. Other events use the
latest committed values at their start. Throwing or timing out follows normal handler rules (logs,
transaction rollback, no retry of code errors), never rolls back settings or blocks the HTTP response.
No handler means no notification. Inbox expiration, pauses and host retries use existing rules; this
is a notification, not a prerequisite for applying settings. Code should always read `ctx.config`.

## Versions, defaults and previews

The released manifest controls live validation and the owner's live controls. Publishing/rollback
changes the schema, not stored overrides. New keys get defaults. Removed keys are hidden and unreadable
but retained until Reset all settings; reintroducing a compatible key restores its value. Renames are remove + add; explicitly
copy a value in the UI if desired. Retyped keys or values invalid under new bounds/choices fall back to
the new default and are marked as reset in the UI; this also applies if new defaults make the total snapshot too large. No automatic type coercion or migration code.
Schema-only changes do not emit `configChanged`; that event describes explicit value edits.

Previews use the draft's schema with independent preview overrides in the current preview generation;
never copy live values implicitly. The config API accepts `preview` mode, checks the draft, and the
Settings section offers a Preview selector. Resetting test data makes preview values fresh. Preview
edits do not enqueue live events; exercise `configChanged` via a preview event with explicit old/new
values in a future extension. Preview message/command runs use those values now.

## API, builder and UI

GET/PATCH `/api/bots/:id/config` accepts optional `preview=true` and `guild` query parameters. It returns
schema, effective and inherited values, explicit overrides, per-key sources, installed server choices,
reset keys, revision, base revision and schema version (live release number or draft source hash).
PATCH supplies a values map, expected revision and schema version; server writes also require the
expected base revision. Null removes an override and `resetAll` clears only the selected layer. Errors name the field and reason;
unknown fields, invalid types, out-of-range numbers and unknown choices are rejected server-side.

The existing bot tools edit `manifest.config` in `/bot/bot.ts`; `check`, `preview`, `save` and owner
release keep their meanings. No second schema declaration tool. The slice adds one short guidance line
pointing to the storage guide for defaults, scope and `configChanged`.
The SDK and authoring guide explain defaults, scope and the change handler. Future combined config/UI
prompt wording and its size guard are proposed in [Bot UI](bot-ui.md); this design changes no prompt.

The slice adds a Configuration section to the bot's Settings tab, with labels, descriptions, groups,
basic controls, showIf, explicit Save, Reset to default and clear validation/conflict messages. These
generated controls never render bot-supplied HTML. Custom HTML belongs in the isolated frame described
in Bot UI. Live and Preview are visibly separate; preview saves do not publish code.

No arbitrary option-count cap: the declared schema must fit 32 KiB of JSON to keep manifest transport
and UI rendering bounded. Individual text values fit 8,000 characters and the complete values map fits
32 KiB, keeping a change's two snapshots within the existing 128 KiB tool-argument budget. Oversized
edits record `limitHit` and explain how to shorten values; use bot storage for documents and bulk data.

## Alternatives

1. A separate builder `set_config_schema` tool and non-versioned schema table: no code save for schema
   edits, but code and controls can diverge and rollback cannot restore their contract.
2. Bot-defined forms and handlers that read/write `ctx.kv`: flexible and familiar, but every bot must
   implement authorization, validation, audit and UI; values lose their separation from application data.

The manifest map keeps one checked contract and reuses versioning, owner auth, previews and event delivery.

## Bot defaults and per-server overrides

Keep one declaration and one resolved `ctx.config`. Add optional `scope: "bot" | "guild"` to each
field. Omitted means `"guild"`: fields are server settings unless declared `scope: "bot"`. A guild field
has a bot-wide value chosen by the owner and an optional override in each installed server.

```ts
config: {
  enabled: { type: "boolean", label: "Enabled", default: true, scope: "guild" },
  greeting: { type: "text", label: "Greeting", default: "Hello!", scope: "guild" },
  // No scope: a server setting too, as if it said "guild".
  welcome: { type: "text", label: "Welcome", default: "Hi!" },
  // scope: "bot": stays owner-only and cannot be overridden by a server administrator.
  ownerNote: { type: "text", label: "Owner note", default: "", scope: "bot" },
}
```

For an event in guild G, resolve each field in this order:

1. The released manifest's default.
2. A valid owner-set bot-wide value.
3. A valid override for G, only for server fields (every field without `scope: "bot"`).

A missing, removed, retyped or otherwise invalid override falls through to the preceding layer;
retain it for compatible rollback and report it in `resetKeys`. An override equal to the inherited
value is still an override: a future bot-default change must not replace it. `null` in a PATCH removes
an override; it is not a stored value. Guild `resetAll` clears only that guild's overrides. Clearing
bot-wide overrides does not clear any guild. Deleting a bot removes all scopes and audit rows.

The dispatcher resolves from one database snapshot at event start and the runtime freezes the result.
Messages, commands, interactions, guild events, guild-bound alarms and future web calls use the
event's trusted guild. A DM, global alarm, webhook or other event with `guild: null` gets bot-wide
values only. A scheduled job or web call must carry an explicitly established, authorized guild in
its host event context; a `guild` string inside arbitrary bot/user arguments never selects config.
Never guess a server from the user's last selection or the bot's only installation. An operation
explicitly targeting a different server must establish a separate context; switching the page's
server does not change an already running event. This continues the existing `host.config()` path in
`src/app/dispatcher.ts` and freeze in `src/runtime/prelude.js`.

Validate the complete effective values as well as the edited layer against the existing 32 KiB
transport bound. A bot-default write validates the defaults themselves, never their merge with a
server's overrides: refusing it there would let a server's manager block the owner. The servers whose
merge would overflow are named in the save's answer (`overflowingGuilds`), and reads there fall back,
reporting the affected keys instead of failing an event, as a schema release's new defaults already
do. Apply fallback from guild overrides to bot values, then to schema defaults. A manager's save
counts server fields only, so a refusal can't measure the owner's bot-only values. No extra
setting-count or installed-guild limit is proposed.

Changing a field from bot to guild scope allows server overrides, and that server's managers then see
its value and default; say so at release review. Changing guild to bot stops reading
and exposing old guild overrides while retaining them for rollback. Never infer a scope migration
from existing rows or silently copy owner-only values into new guild rows.

### Who can see and edit

Server managers have this access now, not as a future proposal: the bot's owner (including one outside
the selected server) and that server's owner, Administrator or Manage Server member may read and
write its server fields, and the write checks again that the bot is still installed there. The
following is how rights divide.

| Caller | Bot-wide settings | A server's guild fields | Source, release, secrets, other servers |
| --- | --- | --- | --- |
| Bot owner or editor | Read/write all defaults | Read/write for the bot's installed servers | Existing owner/editor rights |
| That server's owner, Administrator or Manage Server member | None | Read/write for that server only | None |
| Ordinary member or signed-out visitor | None | None in generated Settings | None |

On one database, managers in strangers' own-app servers see only generated Settings. They
cannot run custom page data or methods. Without server fields they have no page. Ordinary members have no page
there either. An own-app server is a stranger's when `app_guilds.owner_id` is missing, null, or names neither the
bot's owner nor an editor. Per-server storage keeps the usual page access. Owners and editors keep full rights
outside link-added servers, where P7b's rules apply. These page rules do not change settings or picker access in the table above.

Guild-field declarations and fallback values are visible to that server's managers, so they are not
private owner data. Reject `showIf` dependencies from a guild field onto a bot-only field: neither the
hidden field nor its value should leak through the form's visibility. The script still receives the
complete effective configuration; exposing configuration to ordinary members requires an explicitly
authorized custom UI RPC. Configuration is not a place for secrets.

Reuse the existing Discord OAuth login, which already requests `identify guilds email` in
`src/api/auth.ts`. Reuse `managed()`/`managedGuild()` in `src/api/api.ts` and `managesGuild()` in
`src/api/signup-context.ts`: Discord guild owner, Administrator or Manage Server qualifies. Manage
Channels alone does not. A client-supplied role, user id, guild id or permission bitset is never proof.

Intersect the manager's current Discord guilds with this bot's current installations, using the
directory for the shared app and the own-app path. Check both on every read/write; recheck local bot
ownership and installation under the write lock. Fetch current manager permissions before each
write, outside the database transaction; do not trust a login-time snapshot or hold a database lock
while calling Discord. Discord failure fails closed with retry guidance; removal or lost permissions
denies the request and clears the selected server. There is an unavoidable race with a Discord role
change after that check; do not claim atomicity with Discord. Coalesce concurrent lookups as Auth
already does, but do not introduce a long authorization cache.

Grant this access through a limited bot-page view, not by weakening `Bots.owned()` or giving managers
the owner's bot object, logs, code, billing, builder chat or release actions. Keep existing owner
operations and the config endpoint without a guild parameter owner-only. Reuse the same scoped
authorization service for the future custom UI.

### Guild pickers

After primitive guild fields work, add `channel`, `role` and `user` field types, always server fields
(never `scope: "bot"`). Store Discord snowflake strings, never labels. Their declaration default is `""`
(not configured), so bot-wide defaults and DMs remain meaningful; these types cannot store a
bot-wide guild-specific id. The form offers Clear, while Reset removes the override and inherits.

Feed pickers from the selected bot's Discord app and that guild, not a global list. The existing
`Bots.channels()`/`guildChannels()` in `src/api/bots.ts` supplies the channel-listing foundation and
chooses the correct shared or own-app REST client. It is coupled to installation today; extract the
authorized listing rather than embedding that installation flow. Channel options carry a supported
channel-kind filter. Show only candidates the bot can access and the caller is entitled to discover;
the existing channel permission calculation is a foundation, not proof of the caller's visibility.
Owners outside a server can edit non-picker values but must join that server to browse its channels
or members. Role and member lists must follow the same discovery policy. Decided 2026-11-08: a server's managers (owner,
Administrator or Manage Server) may list every channel the bot can see there, private ones included (names only), as
MEE6's and Carl-bot's dashboards do.

Use paginated search for users, with targeted membership lookup for a selected id; do not dump or
assume a complete member cache. Use the bot's directory/cache where complete, then Discord REST
when needed and available under its intents/permissions. If listing is unavailable, say why and
support a pasted id that the server verifies; do not add a new OAuth scope or privileged member
intent just for a picker. Escape names as text. Cache labels briefly by bot/app and guild, not
authorization. Validate on save that the target still belongs to the guild, matches the type, and is
accessible under that field's policy. A picker grants no permission to perform a Discord action.

A later deleted channel/role or departed user is shown as unavailable; the stored id is retained for
audit and the script must handle Discord's missing-target error. Do not perform remote membership
calls at the start of every bot event or silently switch an unavailable target to a different one.
Previews use the existing made-up/copied server data, never live writes or live-only ids.

### Storage, API and notifications

Keep `bot_config` and `bot_config_audit` unchanged as the fallback layer, including existing
environment `scope` values (`live`, `preview:<generation>`). Add `bot_guild_config` keyed by
`(bot, scope, guild)` and a separate guild audit table keyed by `(bot, scope, guild, revision)`.
Guild is a required Discord snowflake, not a sentinel. Reuse config resolution/validation code and
the same bot lock, but keep guild rows out of tables older binaries update by `(bot, scope)` alone.
Do not overload preview generation with guild identity. The server constructs these internal keys;
the caller cannot submit an arbitrary storage scope.

Extend GET/PATCH `/api/bots/:id/config` with an optional `guild` query parameter alongside `preview`.
No guild preserves #664's owner-only response and revision behavior. A guild response includes
authorized schema/values, explicit overrides, per-key source (`default`, `bot`, `guild`), `revision`
(the guild row), `baseRevision` (bot defaults), and `schemaVersion`. Future manager access would expose only guild
fields and their inherited values. PATCH supplies both expected revisions and the schema version;
stale defaults must cause a conflict just like a stale guild edit. Reuse field validation and the
existing atomic config/audit/inbox transaction. A narrow page endpoint lists the caller's permitted
servers and rights without exposing the owner's bot response.

Retain immutable audit rows with environment, guild, actor, schema version, guild revision, base
revision, old/new effective values and changed keys. As in #664, retain them until bot deletion;
server removal does not erase this history. Any future history UI must authorize and project by
scope, with bot-only keys removed for guild managers. An audit-retention policy can be added
separately without changing configuration semantics.

Add `scope: "bot" | "guild"` and `baseRevision` to the proposed `configChanged` event. A guild edit
sets `event.guild = G`, leaves channel null, identifies the actual editor, and includes old/new
effective snapshots for G. Freeze `ctx.config` to `newValues`, as #664 already does. Deduplicate
inbox delivery with environment, guild and revision, not the current `config:<bot>:<revision>` alone.

A bot-default edit keeps one `scope: "bot", guild: null` notification with old/new bot-wide values.
It does not fan out one event per server in the first implementation. This may change inherited
values in many servers; handlers needing per-server reconciliation must handle the bot-scope event
explicitly. `configChanged` remains a notification, never a requirement for effective settings.
Schema-only changes still do not emit it. Saves that only change inheritance, without changing
effective values, are audited but do not emit a value-change notification. Any future manager access must not expose
event logs/audits containing bot-only fields; its UI must receive only its authorized projection.

### Bot page and preview

Keep Live/Preview separate from a server switcher. The owner sees "Bot defaults" plus installed
servers. The current slice has no server-manager view. Show inherited values with
"Using bot default", an explicit "Override for this server" action, and "Use bot default" to clear
one. Guild resets say "Reset this server's settings". Scope changes discard no edits silently: save
or confirm discard first. A selector is navigation, not an authorization boundary.

Keep previews owner-only. Resolve the draft schema against independent preview bot values and
preview guild values in the current generation, using the selected made-up/copied test server.
Resetting test data clears every preview guild row. A preview `configChanged` test runs in preview
storage with explicit old/new values; no live inbox event or manager access. The custom UI uses the
same trusted server selection and config service. `manifest.config` remains the default generated
form; a custom page can extend or replace that form while retaining the host's fallback Settings
entry, validation, scope checks, audit and reset controls. See [Bot UI](bot-ui.md).

### Migration, order and estimates

The scalar slice adds guild tables with its own timestamped migration. Existing `bot_config` rows
and revisions stay the bot-wide fallback; no backfill or change to #664's migration is needed.

Use a new timestamped additive migration; do not edit #664's migration after merge. No value or
revision backfill is needed: old rows already are the bot-wide fallback. Old declarations retain
bot scope and old API calls remain owner-only. Add scoped inbox keys and deploy guild-aware
readers/consumers everywhere before enabling guild fields or edits. Older binaries ignore the
separate guild tables, but also ignore their settings: a binary rollback must disable guild edits
and explicitly report that overrides are inactive until restored. It must not silently promise the
same behavior. Release rollback within the new runtime keeps the schema compatibility rules above.
Remove/reset preview data by environment across all guilds, and retain inactive live overrides when
a bot leaves a server, without
authorizing reads or applying them there. Reinstalling the same bot in the same guild restores those
values; show that restoration in Settings. A deleted bot removes everything.

Build in this order, after the current slice's review:

1. **Owner-only per-server primitive settings (3–4 engineer-days).** Add field scope, storage layers,
   revision conflicts, guild event resolution, scoped notifications and the owner server switcher.
   Demonstrate two servers using different greetings, a third inheriting defaults, a DM using bot
   defaults, and a guild change handler reading the saved value. This is the smallest useful slice.
2. **Server-manager access (3–4 days).** Add the limited bot-page route, current OAuth permission
   checks and authorized projections. Test ordinary-member denial, role revocation, wrong-guild
   requests, removal, own-app/shared-app parity and concurrent fallback/override saves.
3. **Pickers and preview polish (3–5 days).** Channel/role/member lookup, missing ids, permission
   failures, copied test-server data and explicit preview change-event simulation.

These are engineering estimates including focused tests and UI review, roughly 2–3 weeks for one
engineer with review time. They exclude custom UI, whose incremental estimates are in its design.
Before release, test migration/rollback compatibility, schema scope changes, snapshot byte bounds,
preview reset across guilds and a paused or failing change handler. Decide with Miguel whether
bot-default changes eventually need per-guild notifications and whether owners outside a guild
should get broader picker discovery; neither blocks the owner-only primitive slice.
