# Server settings and per-server storage

Status: plan, 2026-11-08. It builds on #664 (bot-wide `manifest.config`) and #675 (per-server overrides). It turns
the "future proposal" parts of [bot configuration](bot-config.md) into the next slices, and adds per-server storage.
Teams (#674) is a separate track. Team roles say who builds a bot. Server managers are the people who use it.

## Decisions (Miguel, 2026-11-08)

1. **Settings belong to the people who use a bot, not only its owner.** Owners (and later teams) set the defaults.
   Anyone with Manage Server, Administrator or ownership in a server where the bot is installed edits that server's
   settings, in two places: the web dashboard and a `/settings` command in Discord that the platform provides.
   Members get nothing from generated settings. A bot can later give them pages or actions of its own (bot-ui.md).
2. **Per-server storage is a platform feature that bots opt into.** A manifest flag gives each server its own SQLite
   database, plus one database the whole bot shares. It is on by default for bots created after it ships. Existing bots
   keep their single database.

## What the code says today

The live code of all 428 active bots that run in more than one server was read through the recorded `/ops/code`
route. Jev classified each one, and Sonnet hand-checked 20 of them; the two agreed on 14 of the 20. Taking Jev's
tendency to over-call "per server" into account:

- About **60%** already key their data by server: `<feature>:<guild>` kv blobs, or a `guild_id` column. The builder's
  template core asks for it, and the builder mostly follows.
- About **25% mix**. Some server data is shared across servers by mistake: giveaways rerolled across servers,
  `ai_history` read by user only, `invite_counts`, shop stock, a singleton kv `cfg`. These are cross-server leaks
  today.
- About **15%** are single-server bots with hard-coded channel and role ids that were later run in a second server.
- 264 of the 428 hand-roll a `/setup` or `/config` command. A typical bot has 4–10 settings: log, welcome or ticket
  channels, staff roles, toggles and short text. The largest has about 17.
- Template bots (`templates/lib/core`) already have a per-server `/settings` gated on Manage Server, with channel,
  role, duration and timezone kinds. #664 has only boolean, text, number and select.
- Scale: 1,373 of the 1,801 active bots run in one server, 311 in two or three, and 117 in four or more (the most is 36).
  Two databases are over 50 MB; the cap is 100 MB.

So generated settings remove the commonest reason a bot writes per-server state by hand: its setup command and
settings table. Per-server storage closes the leaks for new bots, without asking anyone to remember `guild_id`.

## Part 1: settings

### One schema, three editors

`manifest.config` stays the declaration. Fields with `scope: "guild"` are the server's settings; the rest are
owner-only bot-wide values. Three surfaces edit them, and all go through one authorization service and one write path
(#675's lock, revisions and audit):

| Surface | Who | What |
|---|---|---|
| Bot page → Settings (exists) | owner, later team admins | bot-wide defaults, and every installed server's overrides |
| Web dashboard: a server's view of the bot | that server's managers | that server's guild fields only |
| Discord `/settings` (platform) | that server's managers | the same guild fields, in Discord |

**Authorization** is a new `src/api/guild-access.ts`. It answers owner, manager or none for (user, bot, guild):

- the bot's installations, intersected with the user's current Discord guilds where they are owner, Administrator or
  Manage Server (`managesGuild`);
- checked on every read and write, failing closed, with no long-lived cache. This is bot-config.md's rules
  unchanged.

The Discord command checks `event.permissions` on every interaction, as the template core does. Password and MCP
sessions have no Discord tokens, so they get the owner view only.

### Kinds

Add the template core's kinds to `manifest.config`, so one vocabulary serves both:

- `channel`, `channels`, `role` and `roles`: guild scope only, stored as snowflake strings, with pickers fed by the
  bot's app (bot-config.md "Guild pickers");
- `duration`, in milliseconds;
- `timezone`, an IANA name;
- `text` with `max`.

Validation happens on save: the target is still in that guild and is the right type. A deleted target shows as
unavailable, and the stored id is kept.

### Discord `/settings`

`settings` is already a reserved command name (`src/discord/directory.ts:327`).

- **Own app:** the platform registers `/settings` for any bot whose manifest has guild fields.
- **Camel's shared app:** several camel bots share one member in a server, so the command is
  `/camel settings [bot]`, and the bot can be omitted when only one is installed.
- **What it shows:** one page per `group`, with pickers set to the current values, toggles that flip, and a modal for
  text, number and duration. Every click is re-checked for Manage Server.
- **Where it runs:** on the platform's interaction path, never in bot code, so it can't be broken by a bot's bug or
  budget. Saves go through the same write path, and the bot hears `configChanged` with the guild and the actor.

### Builder

The prompt and guide get two sentences, reviewed line by line, replacing the hand-rolled setup advice:

- declare settings as `scope: "guild"` fields and read `ctx.config`;
- never write a setup command or settings table for them, and never hard-code channel or role ids.

Template core's `settings` and `/settings` move onto the platform once kinds are at parity. `core.settings(guild)`
becomes a thin read of `ctx.config`, keeping templates working.

Existing bots change only when the builder next edits them. It may offer to convert a hand-rolled `/setup`. Nothing
is migrated automatically.

### Slices

1. **S1. Merge #664 and #675** after the review fixes and a rebase onto main.
2. **S2. Manager access on the web:**
   - `guild-access.ts`;
   - `GET/PATCH /api/servers/:guild/bots/:bot/settings` (a projection of guild fields only);
   - a "Bots in this server" view;
   - tests, including negative ones: a non-manager, a manager of another guild, a bot not installed, a lost
     permission, and a Discord failure.
3. **S3. Pickers and kinds:** channel, channels, role, roles, duration, timezone, and save-time validation.
4. **S4. Discord `/settings`:** own-app registration, `/camel settings`, component handlers on the platform path.
5. **S5. Builder:** prompt and guide sentences, and template core reading `ctx.config`.
6. **S6. Custom pages:** live pages, and `access: "guildAdmin"` RPC (bot-ui.md, deferred there). Members come after
   Part 2.

## Part 2: per-server storage

### Bot-facing API

```ts
export const manifest = { storage: "server" };   // default for new bots; "bot" (one database) otherwise
```

With `storage: "server"`:

- `ctx.sql` and `ctx.kv` are the event's server database.
- `ctx.shared.sql` and `ctx.shared.kv` are the bot-wide database, for cross-server leaderboards, licence keys, and
  per-user data that follows a person.
- Events with no server use the shared database as `ctx.sql`: webhooks, feeds, DMs, and schedules started without
  one.
- A schedule set during a server's event remembers that server and runs in its database. That means a new `guild`
  column on `bot_schedules` and alarms.
- There is no transaction across two databases. `ctx.sql.transaction` covers one; the guide says so.

**Schema.** A server's database starts empty the first time that server uses the bot. Adopt the template core's
migrations as a platform feature:

- `manifest.migrations`: SQL, oldest first;
- the platform applies them to each database before the first event of each version that adds one, and records them
  in a `_camel_migrations` table;
- the shared database gets its own list (`manifest.sharedMigrations`).

This also ends today's "create table if not exists in every handler" pattern.

### Platform changes

These come from the verified storage research. Every item is in `src/storage`, `src/app` and `src/ops`.

1. **Store ids.**
   - Server: `${bot}--g${guild}`.
   - Shared: `${bot}`, unchanged, so a bot that switches keeps its data as its shared database.
   - Preview: `${bot}--preview-${gen}` plus `--g${guild}`.
   - These fit `BOT_ID`, and `bot_owners`, `bot_log` and `bot_snapshots` need no schema change.
2. **Choosing the store:** `dispatcher.ts:586`, and the admin paths at `:393`, `:414`, `:933`.
   - Two handles per event, opened lazily, so the shared one is opened only when used.
   - Wiring: `bot-sdk.d.ts`, `prelude.js`, `run.ts:634`, `types.ts` (`BotHost`, `BotStorage`).
3. **Routing and order:** keep routing and `BotOrder` by bot in this version. All of a bot's stores live on its owner
   node, and events stay one at a time per bot. Running servers in parallel can come later.
4. **Limits:**
   - 100 MB per store;
   - a bot total that ops can see;
   - store handles closed when idle, because `store.ts:29` never evicts today;
   - the worker-pool slot shared per bot, not per store.
5. **Ops:** `database_mb` and the storage alert sum the bot's stores (`queries.ts:617`, `watcher.ts:1321` join on the
   store id prefix).
6. **Lifecycle:**
   - Bot delete destroys every store.
   - When a server removes the bot, its store is kept 30 days, then deleted. It can be exported during that time.
   - Snapshot GC is unchanged per store.
7. **Export, heal and replay:**
   - Export becomes a zip of `shared.sqlite` plus `servers/<guild>.sqlite`.
   - Heal and replay pick the event's store (`healer.ts:291`, `heal-replay.ts:73`).
8. **Builder tools:** `preview_data` and reset take an optional server (`builder.ts:2908`, `:3238`).

### Slices

1. **T1. Store selection behind the manifest flag:** `ctx.shared`, null-guild fallback, the schedule guild column, and
   tests. No builder change yet.
2. **T2. Migrations as a platform feature:** per database, recorded and checksummed, with failures shown on the bot
   page.
3. **T3. Ops, lifecycle, export, heal:** the items above.
4. **T4. Builder:** new bots get `storage: "server"`, and the prompt and guide say how to use `ctx.shared`.
5. **T5 (later):** parallel servers per bot, and member pages over a server's own database.

## How the work runs

- Opus writes or approves each slice's spec, with file:line references.
- DeepSeek through `px` implements narrow pieces in their own worktrees. A Sonnet agent re-checks every diff against
  the spec and runs its tests before anything is reviewed for merge.
- Prompt and guide sentences are Claude-written.
- Merging needs the full CI on the exact head.

## Open questions

- **Settings on the shared app:** whether `/camel settings` or a per-bot entry in the bot's own command group is
  clearer when there are several bots. Recommend `/camel settings` with a bot picker.
- **Owner view:** whether the owner sees managers' edits live, or only in the audit. Recommend live, with "changed by
  @user in <server>".
- **Teams (#674):** team admins get the owner column of the table above. That needs #674 rebased onto S1, and #639 on
  camelRun reconciled with camelRun #740 (sub-agents only through their parent).

## T1/T2 implementation (2026-11-09)

This slice is opt-in only. Existing bots and new bots without `storage: "server"` retain their single database.
No builder prompts or guides change here; the new-bot default remains T4.

The dispatcher selects the event's store and holds one turn per bot across its stores. Server-mode turns count
against the bot's queue, with the same priority, shedding and page deadlines as single-database events. The shared
schema is checked before the handler can have side effects, including when a previously applied migration list is
now omitted. Each store
commits separately: there is no atomic commit across server and shared databases. A successful shared commit can
remain if the server store's later commit fails.

Migrations are append-only SQL strings. SHA256 checksums and positions live in the protected `_camel_migrations`
table. Pending scripts are committed together before the handler, under the normal SQL guard, deadline and 100 MB
store quota. SQL scripts are split using SQLite's statement-completeness rules. Data changes are captured as
changesets, so nondeterministic values such as `datetime('now')` and `random()` are evaluated once. Schema changes
use the usual DDL recorder; they cannot cause unrecorded writes to other tables through triggers or foreign-key
actions. Perform those data changes explicitly before changing the schema. Changing or removing applied entries
fails visibly through the existing event-problem surface.

Removing a module can leave cleanup for tables that some servers never had. In a migration, a plain
`DELETE FROM table`, optionally with one `WHERE column = literal` filter, does nothing when that target table
is absent. Its original SQL and checksum are still recorded. This exception does not apply to ordinary handler
SQL, subqueries, functions, or other statements; their errors still roll back the pending migration batch.

The referenced dispatcher lines have moved: live execution is in `runUncapped`, previews in `previewRun`, and
selection/migrations in `app/event-stores.ts`. Live and preview schedules retain their guild in Postgres; their
names and cancellation are per bot, guild and name (null guild remains the shared namespace). Schedule limits count
across guilds and scale to at least 50 times the server count, keeping the previous caps as a floor.
Only server-store handles close after five idle minutes. Main and preview-root handles retain their old lifecycle.
An unchanged closed file reopens without S3 restoration after its fingerprint and durable log position are checked.
Drain snapshots groups and their stores in parallel. Ops totals group snapshots once and exclude preview totals. Bot deletion includes guild stores and every preview generation, routing remote previews first.

Deferred: combined database export, event-store-aware heal/replay, builder preview-data server selection, and
30-day retention/removal after a server uninstalls the bot. Existing export and heal tools still address the
bot-wide store. T4 owns new-bot defaults and all builder instruction changes. Parallel servers remain T5.

## T4 implementation, first part (2026-11-09)

Still opt-in: nothing changes for a bot without `storage: "server"`.

- **Builder tools.** `preview_data` takes `server` (a server's id) or `shared: true`. Without either it reads the current
  test server when it has data, otherwise the shared database. The shared table list names the servers that have
  test data (`servers`). A server without test data is not
  given a database by being asked about. `reset_test_data` takes `server` to empty one server's database (and the
  preview schedules set there); without it everything is reset, as before. A bot with one database is told so.
- **Self-healing.** The replay (`src/ops/heal-replay.ts`) runs each event as `EventStores` does: in a copy of its
  server's database with the shared copy as `ctx.shared`, or in the shared copy when the event has no server. The
  version's `migrations` and `sharedMigrations` are applied before the handler inside the event's transaction, so a
  fix that appends a migration is verified, a failed migration is the event's failure, and nothing is kept. A server
  with no database starts empty. Bots with one database get `migrations` the same way when they declare them. A fix
  that switches `manifest.storage` is refused (`fix_failed`): it would leave the data behind.
- **Export.** `GET /api/bots/:id/export` answers a zip of `shared.sqlite` and `servers/<guild>.sqlite` when the release
  has `storage: "server"` or servers have databases; otherwise the SQLite file, unchanged. Copies are read one after
  another, so no moment covers them all.
- **Not done.** A save-time error for a missing `manifest.migrations` (a handler may make its tables itself, and a
  kv-only bot needs none, so it can't be told reliably); the 30-day cleanup after a server removes the bot; the heal
  worker's schema instructions still describe fixing tables in code, not appending a migration.
- **Guide.** `read_guide` server-data ("Per-server data" in docs/guides.md) is its own topic, since the `storage`
  guide had no room; the authoring prompt points a new multi-server bot to it.

## Follow-ups (2026-11-09)

- **Export is streamed.** The zip's entries are stored, not compressed, and written as the reader takes them: one
  database is in memory at a time, and nothing is deflated on the main thread. Past 4 GiB it is zip64. All databases
  together may be 16 GiB (`EXPORT_MAX_BYTES`): by their snapshots' sizes it is refused up front (413
  `export_too_large`); one that grew past it since breaks the download off. The HTTP listener now waits for a slow
  reader, and cuts the connection when a stream fails part-way.
- **Heal copies.** A server's copy is exported when a replay first reaches that server and kept on disk for the attempt;
  the replay opens one server's copy at a time.
- **Reset of one server's test data** waits for the preview's storage turn, so it never deletes a database under a
  running preview.
