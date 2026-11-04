# Bot configuration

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
Channel, role and user pickers need a guild scope and server-side membership validation; the existing
channel-selection UI is for bot installation, not a reusable config control. Defer these together.
Secrets remain in the existing encrypted Secrets section and `ctx.secrets`, never this map or its audit.

## Scope, storage and permissions

The first slice is per bot, editable and readable only by its owner using existing owner authorization.
It applies in every server and DM. Server administrators do not gain access to the owner's settings.
A later explicit per-server scope can allow verified Manage Server administrators for that server;
resolve bot defaults plus that guild's overrides at event start. Do not add per-channel/user scope yet.

Keep a Postgres config row separate from bot versions and SQLite/`ctx.kv`. Store override values with
their declared types and a revision. A save locks the row and the current release, checks the caller's
expected revision and version, validates the complete patch, then commits values, audit and notification
in one transaction. Concurrent/stale saves get a conflict and must reload. Audit records retain actor,
time, release, revision and old/new effective values; bot deletion removes them with the bot.

A live edit enqueues `configChanged` through the existing durable event inbox. It includes old/new
snapshots, changed keys, revision and the owner's identity, with null guild/channel. Its `ctx.config`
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

GET/PATCH `/api/bots/:id/config` (optional `?preview=true`) returns schema, effective values, reset keys,
revision and schema version (live release number or draft source hash). PATCH supplies a values map,
expected revision and schema version; null resets a key to its default and `resetAll` clears all overrides. Errors name the field and reason;
unknown fields, invalid types, out-of-range numbers and unknown choices are rejected server-side.

The existing bot tools edit `manifest.config` in `/bot/bot.ts`; `check`, `preview`, `save` and owner
release keep their meanings. No second schema declaration tool. Add one short builder guidance line:
“Declare editable settings in manifest.config and read ctx.config; owners change them in Settings.”
The SDK and authoring guide explain defaults, scope and the change handler.

Add a Configuration section to the bot's Settings tab, with labels, descriptions, groups, basic controls,
showIf, explicit Save, Reset to default and clear validation/conflict messages. Never render bot-supplied
HTML. Live and Preview are visibly separate; preview saves do not publish code.

No arbitrary option-count cap: the declared schema must fit 32 KiB of JSON to keep manifest transport
and UI rendering bounded. Individual text values fit 8,000 characters and the complete values map fits
32 KiB, keeping a change's two snapshots within the existing 128 KiB event/tool envelope. Oversized
edits record `limitHit` and explain how to shorten values; use bot storage for documents and bulk data.

## Alternatives

1. A separate builder `set_config_schema` tool and non-versioned schema table: no code save for schema
   edits, but code and controls can diverge and rollback cannot restore their contract.
2. Bot-defined forms and handlers that read/write `ctx.kv`: flexible and familiar, but every bot must
   implement authorization, validation, audit and UI; values lose their separation from application data.

The manifest map keeps one checked contract and reuses versioning, owner auth, previews and event delivery.
