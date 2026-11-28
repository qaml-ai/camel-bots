# Templates

Code camel-builder copies into a new bot and then changes to fit what the person asked. Most published bots are a
common kind, and many are several at once (an "all-in-one" bot), so templates are modules that compose: every bot gets
`lib/core/`, plus `lib/<module>/` for each feature, put together by a short `bot.ts`:

```ts
const bot = compose([leveling, custom]);
export const manifest = bot.manifest satisfies Manifest;
export default bot.handlers satisfies Bot;
export const tools = bot.tools satisfies Tools;
```

A bot with a module that has a dashboard page gets the page as `ui/<id>.tsx` and one more line,
`export const ui = bot.ui satisfies Ui;`. A bot without one has no `ui` export and no page, exactly as before pages.

Once copied, the code is the bot's own: there is no shared live library, and the builder edits it freely.
`src/templates/assemble.ts` does the copying: `assembleTemplate(ids)` makes a new bot (files, bot.ts, a NOTES.md
section); `addModules(files, ids)` adds modules to one, never overwriting a file that differs. camel-builder's
`use_template` tool (and `create_bot`'s `templates`) writes them into a bot's draft (`src/templates/draft.ts`); its
description is this catalog's summaries, and BUILDER_TEMPLATES=off takes it out.

## Layout

- `catalog/<id>.json`: one file per module or combo (each template owns its entry): `id`, `title`, `summary` (one line, for the builder's tool
  description), `needs` (modules it needs), `kind` (`module` or `combo`), `modules` (a combo's), `order` (its place in
  compose's list, lower first), `offered` (`false`: not reviewed yet, so the builder is not told of it: it is not in
  `use_template`'s description or list, and `create_bot` and `use_template` refuse it; `assembleTemplate` and the
  tests still use it). Remove the flag when the module is reviewed.
- `lib/core/`: copied into every bot. Its README.md is the API modules are written against.
- `lib/<id>/`: one module. `index.ts` default-exports it (`defineModule`); `README.md` says what to change where.
- `lib/<id>/page.tsx` (optional): the module's dashboard page. It is the one file that moves on the way: a bot has it
  as `ui/<id>.tsx`, since a bot's pages are flat files in `ui/`. Only `page.tsx` at the module's top level is a page.
  `released.json`, `changelog.json` and the record of a bot's copies all name it by the bot's path (`ui/<id>.tsx`),
  and `src/templates/assemble.ts` has the one rule for it (`botPath`, `templateModule`, `templateSource`).

`lib/` is laid out as a bot's `lib/` is, so relative imports (`../core/index.ts`) are the same here and in a bot, and
nothing but a page is moved on the way. Templates are bot code, outside the repository's `npm run typecheck`: tests
check each assembled bot with the real pipeline, and `npx tsc -p templates` checks them in place with the bot check's
options. A `page.tsx` is left out of that (`templates/tsconfig.json`): a page isn't TypeScript's to check, in a bot
either. The page compiler checks it against the bot's `ui`, and `checkBot` in the test harness runs that for every
catalog entry.

## Fixes to templates

Every change to files copied from `templates/lib/` needs a new release, including added files.

1. Change the template files.
2. Add the next version to `changelog.json` (one higher, newest last), `kind` (`safety` or `normal`), the changed or
   added files as bot paths (`lib/...`, and a module's page as `ui/<id>.tsx`), and one plain sentence for bot owners.
   Set `data` to true if the fix changes a bot's stored data in a way the update path can't run or undo: rewriting,
   moving or deleting rows, renaming or dropping a column or table, or a backfill. Such fixes must never be automatic
   updates. A new column with a constant default, added by a new migration, is `data: false`: core adds it at the
   bot's next event, and older code ignores it after an undo.
3. Run `npm run templates:released -- --current` to record the exact file hashes in `released.json`, and the modules'
   page handlers in `released-ui.json`.

The guard in `tests/templates-released.test.ts` tells you if you forgot a step. Released versions are history: the
script refuses to change an existing map without `--force`. Version 1 is #570 (3cbee36b); versions 2 to 4 are the
help desk's crisis line (6b6e5168), the character's /memories in DMs (7b88b841) and the /settings permission fix in #575
(231ad1f4).

**A safety fix never adds, removes or changes a `ui` handler.** A bot with a dashboard exports its modules' page
handlers, so they are part of its manifest, and a changed manifest holds an automatic update for the owner
(`src/templates/update.ts`). A safety fix that touched one handler would be held in every bot with a dashboard and
stop being automatic. Handler changes go in normal releases.

**A new file in `lib/core/` reaches older bots on its own.** Adding a module to a bot (`addModules`) writes every core
file the bot lacks and leaves the ones it has, so a bot made before the file gets it beside its older core, and a
bot's check reads every `.ts` file, imported or not. A new core file has to typecheck beside every released core, or
its code goes in a file core already has: the page handlers are in `compose.ts` for this reason. The version 1 bots in
`tests/templates-update.test.ts` are today's files with version 1's laid over them, so they stop releasing when a new
core file doesn't.

**A module's page handlers are add-only.** A bot keeps its copy of a page once its owner has changed it, while the
module's code under it goes on updating, so a page from any release must work against every later release of its
module. Once released, a data or method (a module's `ui`) keeps its name, still takes every argument it took, and
still answers every field it answered. New names, new optional arguments and new answer fields are free; for anything
else, add a new name beside the old one. Who may run it (`needs`) only grows: a release may add a permission to a
handler's `needs`, never take one away, so that loosening who may ban is never an accident.
`released-ui.json` is the record (each released handler's `needs`, `input` and `output`),
`src/templates/released-ui.ts` the rule, and `tests/templates-pages-copy.test.ts` the guard: it fails when the tree
loses or narrows a released handler or takes a permission away from one, and when the record is behind the tree. The
script refuses to record any of those, `--force` or not (`--force` replaces `released.json`'s history only).

**A bot from before pages updates first.** A module's page needs a `lib/core` that can hold one (version 6, with
`checkSetting`, `checkSettingIn`, `problems` and no flag for `needs`: `PAGES_CORE` in `src/templates/assemble.ts`),
and adding a module never writes over the `lib/core` a bot has. So
`use_template` refuses to add a module with a page to a bot whose `lib/core` is older, writes nothing, and tells
camel-builder to update the bot's template parts first (`template_updates`, then `update_templates` with the owner's
yes) and then add the module. It refuses in that case only: a module without a page is added to any bot as before.
So a catalog module calls no core API newer than those cores have: `CORE_API_SINCE` (same file) says which core first
had each call, and `tests/templates-pages-copy.test.ts` scans every module's code against `PAGES_CORE` for a module
with a page and release 19's core (3) for one without. The first module with a page to call `checkIdsIn` (core 7)
raises `PAGES_CORE` to 7.

Bots' copies are recorded in `bot_template_files`: each copied file's original hash and templates version.
Source lives in camelRun, so a table keeps the record outside the files the builder can see and edit.

### Updating live bots

`src/templates/update.ts` plans from the live version's pinned sources. It changes only current template paths in
core and installed catalog modules, including unoffered modules. A recorded original hash must match; without a
record, the exact content must match a released hash. One edited or deleted file in the move blocks the whole move.
The target is the current tree. `bot.ts` (but for a page's two lines, below), `NOTES.md`, and files outside that tree
stay as released.

A module's page (`ui/<id>.tsx`) has rules of its own, because it is the owner's to change and only calls its module by
add-only names. It never blocks a move. The copy the bot was given, untouched (its recorded hash, or a released one),
moves with the module's code, and goes if the templates removed it. A page the owner changed, wrote themselves or
deleted stays exactly as it is, and the module's code still updates. A fix that changes only a page is pending only
for a bot whose copy of the page moves. `ui/<id>.tsx` of a module the bot doesn't have is the bot's own page.

A page the bot never had (no file, and no record of one) is added on the owner's request only, in the same release,
decision and undo as the move; every plan's `pages` says what a request would add. bot.ts is never made again, since
it holds the bot's storage mode: it gets `UI_EXPORT` by one anchored edit (`uiExportEdit`: `Ui` in its one camel-bots
type import, the export after its tools line), or already has it, or the page is not added and camel-builder gets the
lines to add by hand. A page is not added either when it was taken out after it was added (a record and no file; a
rollback to a version from before its record takes the record too, as an undo does, so the page is offered again), lib/core after the
move is older than `PAGES_CORE`, any of the module's or lib/core's code differs from the template's (compose.ts checks
every page call), the bot would lose the Settings
page it has with no page of its own (`manifest.config`), or the modules' page handlers (32 data and 32 methods) or the
bot's pages (10) would pass a bot's limits. If the release's check refuses a page, the fixes go again without the
pages and bot.ts's line, in the same lock, and the decision's `detail.pagesDropped` says why. An update that wouldn't
fit (src/templates/fit.ts) with its pages is sized again as its fixes alone: when those fit, they go without the pages
(each left out as `too_big`, `detail.pagesTooBig`) and nothing is held; only when the fixes alone don't fit does it
wait whole, held as `too_big`. The owner's no to a
page is never no to the fixes: `update_templates`' `pages` lists the module ids they said yes to (`PlanInput.asked`),
and only those go in. Left out or `[]`, it applies every fix without any page.
Once a module has a page, `released.json` must list it: the service refuses to start a plan when the tree and the
newest release differ, for every bot.

`TemplateUpdates({ db, bots, drafts, versions, workers, enabled, dir })` provides `plan`, `preview`, `apply`, `undo`,
`sweep`, and `dryRun`. Pass `workers: builder.workers` so it can use `BotWorkers.holds`; without it, a bot with a
known worker waits. `dir`, `changelog`, and `released` can be supplied for tests. `src/templates/update-sweep.ts` runs
the sweep every 30 minutes on the node that holds the `ops:template-updates` lease. Owners are told by
`OwnerNotices.deliverTemplateUpdates`, camel-builder has `template_updates`, `update_templates` and
`undo_template_update`, and `scripts/ops.ts template-updates` is the dry run
([operations](../docs/operations/template-updates.md)).

`sweep({ limit: 20 })` is for the lease holder. It does nothing unless `autoUpdatesFromEnv(env)` reads exactly
`TEMPLATE_AUTO_UPDATES=on`. It applies only safety fixes with no data changes. A normal fix holds the whole move
for `apply(bot, { mode: "request", user })`; a data fix is refused in either mode. `apply` returns a status, reason
code, plain reason, and any new decision row. A refusal does not release anything. `dryRun({ concurrency: 4 })`
reads every released bot, including unreadable ones, without writing decisions, taking locks, or writing camelRun.

A draft waits while it is unsaved, saved differently from live (notes and scratch files included), held by a worker, or
(automatic updates only) opened in the builder in the last 30 minutes. A request ignores the builder signal. Waits are
recorded once and checked again after six hours; applied, failed, blocked, held, and undone targets are never tried
automatically again. The exceptions: an applied update whose draft could not be restored (`draftStale`) is decided
again if a later publish brings the old files back, and a check that stopped on an infrastructure error is retried. Undo uses
normal rollback and also refuses a dirty draft. It restores the old original hashes for future template versions.

Checks share the normal release's bundle and typecheck. They also check all files against `BUNDLE_LIMITS`: 200 files,
256 KB each, 2.5 MiB of sources, and a 4 MB bundle. Lint warnings do not prevent a release. A per-bot advisory lock
serializes updates and undo; the publisher also compares the live version before replacing it.

Two existing APIs limit the guarantees. camelRun's restore has no expected-sequence condition, so an edit between
the final sequence check and restore can still be overwritten. The node's publisher moves the live pointer before
finishing Discord and agent synchronization. If that synchronization fails with the new version live, the update is
recorded as applied with `detail.publishWarning`, keeping it undoable. It is not an untouched-live failure. A process
or database failure between publishing and recording the decision can also leave a live release without its update
row. These need changes to the restore and publish APIs before atomicity across those services can be guaranteed.

## Adding a module: the checklist

1. **A folder** `lib/<id>/`, the id 1-16 lowercase letters, digits and `-`. `index.ts`:
   `export default defineModule({ id, title, description, ... })`. Short files, one job each (leveling: settings,
   store, earn, rewards, views, admin).
2. **Commands** in the module's own `group` (`group: "level"`): a name is unique within its group, so `mod setup`
   and `verify setup` can both be (`event.group` says which; compose refuses one group and name in two modules).
   Staff ones with `requires`, private ones `ephemeral`. Keep the command text small: names, descriptions, options and
   choices of every module add up to Discord's 8,000 characters, and an all-in-one bot composes eight or more modules.
   Aim for 600 characters a module (leveling: 386); the catalog test prints each entry's.
3. **customIds** start `<id>:` and stay under 60 characters (camel prefixes them); carry state in them
   (`leveling:top:2`). Modals are named `<id>-…`.
4. **Tables** named `<id>_…`, made by `migrations` (append-only: never edit or reorder one that shipped; add an
   `alter table`). Every table has a primary key, `guild_id` first (one database serves all of a bot's servers); Discord
   ids are TEXT; values go in `?` parameters.
5. **Settings** in a `settings.ts` (`as const satisfies Settings`), read with `await core.settings(guild)`. A channel the
   module posts in is a `channel` setting; staff change it in /settings.
6. **Posting** to a channel a server chose goes through `core.post({ guild, channel, purpose }, message)`, never
   `ctx.discord.send`: it counts refusals, stops, and shows the problem in /settings. Answering the event is `ctx.reply`.
7. **Later and bulk work**: `core.timers.set` for anything at a time (never `ctx.schedule`: a bot has 200 alarms and
   25 schedules in all; `sooner: true` for a debounce; a Date for a deadline, as a number over a year throws); a
   `sweep` hook for hourly tidying (never a manifest schedule of its own); `core.queue.add` with a `job` handler for
   actions on many members or under a cap (DMs, roles, moderation, deletes). Each timer handler does one short thing:
   an alarm starts due timers for 8 s, then the rest wait a second. A loop that may run long checks `core.timeLeft()`
   and `core.callsLeft()` (an event makes 1,000 platform calls at most, and past that every write is undone), stops
   early, and goes on from a timer.
8. **The message handler is the hot path**: a bot's events run one at a time across all its servers. Core costs two
   queries per message; add at most one or two, and no Discord call unless acting on the message. Return `STOP` only
   when later modules must not see it (it was deleted). A module that answers skips `event.message.forOtherBot`; one
   that acts only on messages addressed to the bot sets `messageEvents: "addressed"` in its manifest (compose skips it
   for the rest, and the whole bot asks for only those when every such module does); a passive one (XP, logs) says in a
   comment why it reads them all.
9. **Who may**: commands use `requires`; buttons, selects and form submits check `event.permissions` for Discord
   permissions (no lookup or manifest flag). For configured staff roles, check `core.isStaff(guild, user, roles?)` and
   set `staff: true` on the module; acting on a member checks
   `core.mayActOn(guild, actor, target, verb)` first. Read members with `core.member(guild, user)` (once per event for
   every module; no manifest flag), not ctx.discord.fetchMember.
10. **Flags** the module uses in its `manifest` (`roles`, `messages`, `moderation`, …). compose ORs them and sets the
    flags a handler needs (`reactions` for a `reaction` handler). On the module: `staff`, `timezone` (it reads
    `core.timezone`: General shows the server's zone) and `firstAgent` (its agent is the voice persona; one module).
11. **Other modules**: never import their files. Tell them with `core.emit(name, data)`, listen with `on: { name }`,
    read them with `core.module(id)` (an `api(ctx, core)` you declare for yours), and add your events, answers and api
    to `lib/core/events.ts`, the one place they are typed. Shared state is core's: raid mode (`core.raid`), the time
    zone and the staff roles. React to settings with `settingsChanged`, to /settings' Recheck with `recheck`.
12. **No state at the top level**: no `let`, `var` or empty `[]`, `{}`, `Map`, `Set` (each event is a fresh sandbox, and
    draft-lint warns). Constants are fine.
13. **README.md**: what it does, its commands, settings and tables, and where to change what. The builder reads it.
14. **catalog/<id>.json**: its entry, with `order` (moderation and filters early, since they can STOP; leveling 50; AI chat
    late).
15. **Size**: a module's own bundle (its bot's bundle less core alone's) aims for its tier in docs/templates/seams.md
    (90, 60 or 45 KB) and may reach 1.5 times it with only must-haves left; moderation, the flagship, has 190 KB. The
    commonest all-in-one leaves 512 KB of the 4 MB limit for the bot's own code. `tests/templates.test.ts` checks it and
    prints each.
16. **Tests** in `tests/templates-<id>.test.ts`, with `tests/template-harness.ts` (below). `tests/templates.test.ts`
    already checks every catalog entry (bundle, typecheck, draft-lint: no problems and no warnings; command limits;
    typecheck time; the bundle budget). draft-lint judges each module apart: its `message` handler (and the functions
    it calls) checks `forOtherBot` or `mentionsBot` if it answers, unless it is a filter (deletes, or returns `STOP`)
    or its manifest says `messageEvents: "addressed"`; its bans, kicks, timeouts and role changes need a `requires` or
    `core.isStaff` in its own folder (core's /settings covers no one). Write the spec's acceptance scenarios as tests.
17. **A dashboard page** (optional): `page.tsx` beside `index.ts`, and what it reads and does in the module's `ui`
    (`lib/core/README.md`, "A module's dashboard page"). Every handler says who may run it (`needs`, Discord
    permissions). An action is checked fresh from Discord on each call, and the bot's owner and editors get nothing
    for free. A read costs no call to Discord for the owner, or for a server manager when it needs only Manage Server,
    so give reads `["manageServer"]` and no more unless they must have it. Every handler takes the server and the
    person from `who` alone, and keeps to that server's rows. Data only reads and has an `empty` answer in its
    `output`'s shape, given only while the module's tables don't exist. At most 4 data and 5 methods (`PAGE_BUDGET`:
    a bot has 32 of each, and the commonest all-in-one keeps to 24 so the bot's own pages have 8); moderation, the
    flagship, has 5 and 7 (`PAGE_FLAGSHIP` in `tests/template-harness.ts`). Handlers without a
    page reach no one: the page API runs a read or an action only when one of the bot's pages fetches or calls it, and
    takes only the argument names a page sends, so a new optional argument reaches the handler only from a page that
    sends it (docs/design/pages.md, "A method runs only as a page offers it"). Once released, the names are add-only
    and `needs` only grows ("Fixes to templates"). Test it as each of `PAGE_PEOPLE` (below).

## Testing a module

`TemplateRig` runs a bot through the real runtime as a preview does (v8-exec, Discord recorded and checked as live,
the database as live keeps it). Ada owns both test servers; Bo and Cy are members. `tests/templates-core.test.ts` uses
every part.

```ts
const rig = await TemplateRig.start(["tickets"], pool);   // catalog ids, or a bot's files
try {
  const run = await rig.command("ticket panel");          // a name, or "group name"
  const id = rig.lastMessageId(run);
  await rig.click("tickets:open:support", { messageId: id, user: { id: IDS.bo, name: "Bo" } });
} finally { rig.close(); }
```

- **Events**: `message(text, { user, channel, mentionsBot, fromBot, forOtherBot, replyTo })`, `command(name, options,
  { user, channel, guild, permissions })`, `click(customId, { messageId, values, modal, fields, user })`,
  `member("join" | "leave", { user })`, `agent({ key, text, phase, error, data })` (a turn ending), `tool(name, args,
  { user, agent })` (`outcome.result` is its return), `speech(text, { user, addressed })`, `voiceChange("join" |
  "leave" | "move", { user, channel })`, `alarm()` (core's timer, at its time), `schedule("core:sweep")`.
- **What it did**: each returns a `Run`: `outcome` (ok, error, logs), `actions` (replies, sends, edits, what Discord
  would be asked), `calls` (every ctx.discord call), `sql`, `logs`, `agentSends` (`ctx.agent().send`) and `voice`
  (`ctx.voice` calls). `rig.agentSends` keeps them all. `textOf`, `components` and `lastMessage` read messages.
- **As Discord does**: a command with `requires` is refused Bo and Cy without the `permissions` given (`outcome.reason`
  "refused", nothing ran); with the manifest's `messageEvents: "addressed"`, a message that isn't addressed is never
  delivered ("not_delivered"). `getServer`'s owner is Ada.
- **Discord saying no**: `rig.refuse.set(channel, text)` for sends, `rig.refuseRoles.set(role, text)`, and
  `rig.refusals.set("kick", text)` for any ctx.discord method (or `"kick:<user>"`, `"addRole:<role>"`), and
  `"agent.send"` for agents. Use camel-bots' words: "slow down: …" is a cap, "rate limited … (try it again later)" a
  backlog.
- **The server**: `rig.roles` (who holds which role), `rig.history` and `rig.addHistory(channel, text)` (what
  fetchMessages reads back), `rig.inVoice` (who is in which voice channel), `rig.ai` and `rig.decide` (the AI's
  answers), `rig.query` and `rig.exec` on the bot's database between events, `rig.update(files)` for a new version.
- **Roblox, secrets, the network**: `rig.roblox` answers ctx.roblox when a test sets one (the fake the roblox module's
  tests use is tests/templates-roblox-rig.ts); unset, ctx.roblox throws as live where Roblox isn't set up.
  `rig.secrets` holds the bot's secret names (ctx.secrets), and `rig.fetches` lists every ctx.fetch the bot made: the
  rig answers 404 and never leaves the machine.
- **Twitch and feeds**: `rig.twitchApi` answers ctx.twitch when a test sets one (the fakes the streams module's tests use
  are tests/templates-streams-rig.ts); unset, ctx.twitch throws as live where Twitch isn't set up, and so does ctx.feeds
  with `rig.feedsApi` unset.
- **A module's page**: `rig.page("data" | "method", name, args, { user, rights, guild, preview })` calls one of the
  bot's page data or methods as camel calls it (`outcome.result` is its answer; `outcome.reason` is "request" when
  camel turned the call away itself, "code" when the bot's code refused). `rig.pageAs(who, op, name, args)` calls as
  one of `PAGE_PEOPLE`: `owner`, `manager` (Manage Server), `staff` (kick, ban, timeout, no Manage Server), `member`,
  `editor` (edits the bot, isn't in the server, and camel still says "owner") and `otherServer` (Manage Server in the
  second server only). Each has camel's `rights` and, apart from them, what Discord says they hold (`rig.inServer`,
  by `"<guild>:<user>"`; set it between calls to take a permission away). Data runs read-only, as live. `run.calls`
  is what the call asked of Discord: count it, since a read by the owner or a manager should ask nothing.
  `PAGE_BUDGET` and `pageBudgetProblems` are the limits. tests/templates-pages-rig.ts has a test-only module with a
  page (`pagedBot`, and `pagedTemplates` for a templates folder of its own).
- **Size**: `bundleSize(ids, pool)` and `BUNDLE_BUDGET`; `checkBot(files, { pool })` is camel-builder's check, timed,
  with the bot's pages through the page compiler.

### Pictures of a module's page

The web mock shows a module's dashboard page answered by its real handlers, recorded on a seeded server:
`?mockPages=replay-<module>` puts it on bot_mochi (`replay` puts every recorded page there). Nothing in it is written
by hand (web/src/api/mock/pages-replay.ts reads web/src/api/mock/replay/<name>.json). A module may have more recordings
than its first: a seed file's other exports, each its own line in tests/page-replay-seeds/index.ts and its own file
`<module>-<variant>.json` (`?mockPages=replay-<module>-<variant>`; `replay` shows only each module's own).
tests/page-replay-seeds/moderation.ts has `empty`: a new server's page, nothing written yet.

- **The seed**: tests/page-replay-seeds/<module>.ts, one default export (`ReplaySeed`, tests/page-replay.ts), and its
  line in tests/page-replay-seeds/index.ts. It makes a busy server on the rig, with events where they are cheap and
  `rig.exec` for bulk: about a page and a half of each list keeps the file to a few hundred KB. It can return `extra`
  fetches (a search word), `search` words (each searchable list is recorded with that `q`, and the pictures type each into its search box, so a no-match word gets a picture) and `press`es, run after every read, whose `{ done }` words the mock answers with (any other
  press says "Done."; nothing changes after one). tests/page-replay-seeds/moderation.ts is one.
- **Record it** on the pool (it needs v8-exec), and bring the file back:

  ```sh
  scripts/sprite-test --dirty --artifacts=web/src/api/mock/replay --output=/tmp/replay HEAD npm run replay:record -- <module> && cp /tmp/replay/shard-1/<module>.json web/src/api/mock/replay/
  ```

  A module id records every recording of it (variants too), `<module>-<variant>` one; the `cp` takes them all.

  It asks every fetch the page makes of the module's handlers, as camel calls them for the bot's owner: the page as it
  opens, each filter's choices at pages one and two, and each Window's fetches for every row of every list that opens
  it. Names the server adds (`format="user"`, mentions) come from the rig's people and the test server's roles, and
  the seed's `names`. The recording also keeps the server's own lists (`server`: channels with their kinds, roles with
  their colours, people, emojis, from `names`: `channels`, `kinds`, `roles`, `members`, `emojis`), which the mock's channel,
  role, member and emoji pickers answer with while a recording is on, so a Form's recorded default id shows its name.
- **The pictures**: every Tab, each list's first-row Window, the confirm window of each Button the first rows and
  the Windows show and of each Button the Tab has outside its lists' rows, the searched words, at 1920, 1440, 1100 and 390 wide, in English, French and Japanese, into
  web/replay-shots/<module>/ (gitignored, and not in Playwright's `test-results`, which every run wipes; or `SHOTS_DIR`) with an INDEX.md. Times read in New York's. A page whose Tabs are hidden is pictured as one "page" picture. `REPLAY_AS=member` (or `admin`) pictures it as that viewer sees it, `-as-<who>` in the names. Several recordings go in one run, comma-separated:

  ```sh
  scripts/sprite-test --dirty --artifacts=web/replay-shots --output=/tmp/shots HEAD bash -lc 'cd web && npm ci && npx playwright install chromium && SHOTS=1 REPLAY=<module>,<module>-<variant> npx playwright test --project=screenshots e2e/replay-screenshots.spec.ts'
  ```

  They come back in /tmp/shots/shard-1/<module>/.
- **When it goes stale**: tests/page-replay.test.ts fails, saying the record command, when the page's compiled tree
  changed, an answer no longer fits its handler's `output` or its args the `input` (a press likewise), who may call a
  handler or an `empty` answer changed, or a fetch the page makes as it opens (or a Window's, for a recorded row) has
  no answer. After changing the page or a handler, record it again.

## What a composed bot costs

Measured on this machine (tests/templates.test.ts prints them): typecheck in a worker, cold (new worker) and warm.

| Bot | Files | Code | Bundle | Typecheck cold / warm | Command characters |
|---|---|---|---|---|---|
| core alone | 24 | 145 KB | 77 KB | 0.57 s / 0.17 s | 156 of 8,000 |
| core + leveling | 33 | 159 KB | 94 KB | 0.58 s / 0.17 s | 592 of 8,000 |
| core + tickets | 34 | 171 KB | 101 KB | 0.59 s / 0.18 s | 394 of 8,000 |
| core + welcome | 32 | 157 KB | 90 KB | 0.59 s / 0.17 s | 389 of 8,000 |
| core + moderation | 36 | 189 KB | 112 KB | 0.60 s / 0.19 s | 721 of 8,000 |
| every module at once (before the full builds) | | | 184 KB (35% of the old 512 KB) | 0.15 s warm | |

Core v2 (the bus, raid mode, the time helpers, failures, the General page) added 20 KB to every bot's bundle and no
measurable typecheck time (warm, before and after: core 0.12/0.09 s, the four modules at once 0.16/0.15 s). A bundle
is parsed again by every event, at about 1.5 ms of CPU per 100 KB on this machine: a 400 KB bot spends about 12 ms of
its 2 s.

`satisfies` in bot.ts costs about 10 ms of a typecheck. The check's limits: 15 s, 384 MB, 2 workers a node.

A message event in a core + leveling bot runs three queries (core's migration check, the server's settings, leveling's
XP upsert) and no Discord call, unless someone levels up. Each module's part runs in its own savepoint, which costs two
ctx calls more and no query. With moderation first, a clean message runs four (its
repeats row) and one `ctx.decide` (its AI check), and no Discord call unless a rule catches it. With hearBots set by any module, every module's message
handler gets bots' messages too (`event.message.fromBot`): skip them unless the module wants them.
