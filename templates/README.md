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

Once copied, the code is the bot's own: there is no shared live library, and the builder edits it freely.
`src/templates/assemble.ts` does the copying: `assembleTemplate(ids)` makes a new bot (files, bot.ts, a NOTES.md
section); `addModules(files, ids)` adds modules to one, never overwriting a file that differs. camel-builder's
`use_template` tool (and `create_bot`'s `templates`) writes them into a bot's draft (`src/templates/draft.ts`); its
description is this catalog's summaries, and BUILDER_TEMPLATES=off takes it out.

## Layout

- `catalog.json`: one entry per module or combo: `id`, `title`, `summary` (one line, for the builder's tool
  description), `needs` (modules it needs), `kind` (`module` or `combo`), `modules` (a combo's), `order` (its place in
  compose's list, lower first).
- `lib/core/`: copied into every bot. Its README.md is the API modules are written against.
- `lib/<id>/`: one module. `index.ts` default-exports it (`defineModule`); `README.md` says what to change where.

`lib/` is laid out as a bot's `lib/` is, so relative imports (`../core/index.ts`) are the same here and in a bot, and
nothing is rewritten on the way. Templates are bot code, outside the repository's `npm run typecheck`: tests check each
assembled bot with the real pipeline, and `npx tsc -p templates` checks them in place with the bot check's options.

## Adding a module: the checklist

1. **A folder** `lib/<id>/`, the id 1-16 lowercase letters, digits and `-`. `index.ts`:
   `export default defineModule({ id, title, description, ... })`. Short files, one job each (leveling: settings,
   store, earn, rewards, views, admin).
2. **Commands** in the module's own `group` (`group: "level"`), names unique across every module (`event.name` has no
   group: compose refuses a name two modules use), staff ones with `requires`, private ones `ephemeral`. Keep the
   command text small: names, descriptions, options and choices of every module add up to Discord's 8,000 characters,
   and an all-in-one bot composes eight or more modules. Aim for 600 characters a module (leveling: 386); the catalog
   test prints each entry's.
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
   25 schedules in all); `core.queue.add` with a `job` handler for actions on many members or under a cap (DMs, roles,
   moderation, deletes). A loop that may run long checks `core.timeLeft()`.
8. **The message handler is the hot path**: a bot's events run one at a time across all its servers. Core costs two
   queries per message; add at most one or two, and no Discord call unless acting on the message. Return `STOP` only
   when later modules must not see it (it was deleted). A module that answers skips `event.message.forOtherBot`; a
   passive one (XP, logs) says in a comment why it reads them all.
9. **Who may**: commands use `requires`; staff buttons and selects (which have no `requires`) check
   `core.isStaff(guild, user)`, which needs `roles` or `moderation` in the manifest, and set `staff: true` on the module.
10. **Flags** the module uses in its `manifest` (`roles`, `messages`, `moderation`, …). compose ORs them and sets the
    flags a handler needs (`reactions` for a `reaction` handler).
11. **No state at the top level**: no `let`, `var` or empty `[]`, `{}`, `Map`, `Set` (each event is a fresh sandbox, and
    draft-lint warns). Constants are fine.
12. **README.md**: what it does, its commands, settings and tables, and where to change what. The builder reads it.
13. **catalog.json**: its entry, with `order` (moderation and filters early, since they can STOP; leveling 50; AI chat
    late).
14. **Tests** in `tests/templates-<id>.test.ts`, with `tests/template-harness.ts`. `tests/templates.test.ts` already
    checks every catalog entry (bundle, typecheck, draft-lint: no problems and no warnings; command limits; typecheck
    time). draft-lint judges each module apart: its `message` handler (and the functions it calls) checks
    `forOtherBot` or `mentionsBot` if it answers, unless it is a filter (deletes, or returns `STOP`); its bans, kicks,
    timeouts and role changes need a `requires` or `core.isStaff` in its own folder (core's /settings covers no one).
    Write scenarios for the module with `TemplateRig`: `message`, `command`, `click`, `alarm`, `query`/`exec`
    on its database, `refuse` (a channel's sends) and `refuseRoles`. Leveling's in tests/templates.test.ts show the way.

## What a composed bot costs

Measured on this machine (tests/templates.test.ts prints them): typecheck in a worker, cold (new worker) and warm.

| Bot | Files | Code | Bundle | Typecheck cold / warm | Command characters |
|---|---|---|---|---|---|
| core alone | 18 | 88 KB | 57 KB | 0.52 s / 0.12 s | 156 of 8,000 |
| core + leveling | 27 | 115 KB | 78 KB | 0.55 s / 0.14 s | 592 of 8,000 |
| core + tickets | 28 | 128 KB | 86 KB | 0.57 s / 0.16 s | 394 of 8,000 |
| core + welcome | 26 | 113 KB | 75 KB | 0.56 s / 0.14 s | 389 of 8,000 |
| core + tickets + welcome + leveling | 45 | 181 KB | 124 KB | 0.62 s / 0.19 s | 963 of 8,000 |
| core + moderation | 30 | 146 KB | 97 KB | 0.62 s / 0.17 s | 721 of 8,000 |
| core + moderation + leveling | 39 | 173 KB | 118 KB | 0.66 s / 0.20 s | 1,107 of 8,000 |

`satisfies` in bot.ts costs about 10 ms of a typecheck. The check's limits: 15 s, 384 MB, 2 workers a node.

A message event in a core + leveling bot runs three queries (core's migration check, the server's settings, leveling's
XP upsert) and no Discord call, unless someone levels up. With moderation first, a clean message runs four (its
repeats row) and one `ctx.decide` (its AI check), and no Discord call unless a rule catches it. With hearBots set by any module, every module's message
handler gets bots' messages too (`event.message.fromBot`): skip them unless the module wants them.
