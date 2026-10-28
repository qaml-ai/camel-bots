# lib/core: how this bot's modules work

This bot is modules (`lib/<module>/`) put together by `compose([...])` in `bot.ts`. Core gives them one manifest, one
handler per kind of event, `/settings` and `/help`, and the helpers below. It is the bot's own code: change it when
needed, but every module relies on it, so keep its functions' shapes.

## A module

```ts
import { defineModule, STOP } from "../core/index.ts";
export default defineModule({
  id: "greeter",                       // customIds start "greeter:", tables "greeter_"
  title: "Greeter", description: "Says hello.",
  manifest: { commands: [{ name: "hello", group: "greet", description: "Say hello" }] },
  migrations: ["create table if not exists greeter_seen (guild_id text not null, user_id text not null, primary key (guild_id, user_id))"],
  settings: { channel: { kind: "channel", label: "Hello channel" } },
  async message(event, ctx, core) { if (event.message.forOtherBot) return; /* return STOP to end the chain */ },
  async command(event, ctx, core) { await ctx.reply("Hello!"); },
});
```

Handlers (all optional) get `(event, ctx, core)`: `message` (every module in order, until one returns `STOP`),
`command` (its commands, by name), `interaction` (customIds starting `<id>:`, and its commands' forms), `timer`,
`job`, `schedule` (its manifest schedules), `agent`, `reaction`, `member`, `messageEdited`, `messageDeleted`,
`voice`, `boost`, `audit`, `speech`, `authorized`, `tools`, and `panelText(guild)` (lines on its /settings page).

- A throw is logged with the module's id; other modules go on. A command or click that throws gets a private
  "Something went wrong" and the event fails (its writes are undone), as without compose.
- Command names are unique across all modules (`event.name` has no group). Put a module's commands in its own group.
- **This bot's own code** (what no template does) is a module too: `defineModule({ id: "custom", ... })` in bot.ts
  or its own file, listed last in `compose([...])`.

## Migrations

`migrations` is a list of SQL statements, run once each, in order, by the first event that sees them (core keeps
what ran in `core_migrations`: one query per event). Never edit or reorder one that ran: add a new one
(`alter table greeter_seen add column at integer not null default 0`). A module whose migration fails is off (its
handlers don't run, the logs say why) until it is fixed; the rest of the bot works.

## Settings

Per server. Kinds: `channel`, `channels`, `role`, `roles` (ids, null or [] when none), `toggle`, `number` (`min`,
`max`, `integer`), `text` (`max`), `choice` (`choices: { value: "what it means" }`), `duration` (ms; people type
"10m", "2h", "1d"). Each has `label` and `help`; channel and role ones may say what `empty` means.

- `await core.settings(guild)` gives every value, typed, with defaults (one query per event for all modules).
- `await core.setSetting(guild, key, value)` changes one (a module's own command, say).
- `/settings` (Manage Server, private) shows a page per module: pickers start on the current values, toggles flip,
  numbers, times and text open a form. Problems (below) show at the top of their module's page with a Recheck button.

## Posting, and problems

`await core.post({ guild, channel, purpose: "level-up" }, message)` sends to a channel a server chose. It never throws
for Discord's refusals: it returns `{ ok: true, id }` or `{ ok: false, problem, text }`. It fits the message to
Discord's limits (2,000 characters, embeds', a layout's 4,000) and leaves empty parts out. After 3 refusals in a row
to the same channel (not added there, no permission, deleted) it stops trying there, once more every 6 hours, and
shows why in /settings. `await core.problem(guild, purpose, text)` shows a problem of the module's own (`null` clears).

## Timers

`await core.timers.set({ guild, kind, key, when, data })` runs the module's `timer(timer, ctx, core)` at `when` (a
Date, or a delay in ms); setting the same kind and key again moves it; `core.timers.cancel({ guild, kind, key })`.
Any number, across servers, on one alarm (`core:timer`): never use `ctx.schedule` in a module. A timer runs once; a
handler that throws isn't run again. In a preview, fire the `core:timer` schedule by hand: timers due by its time run.

## The queue

`await core.queue.add(guild, kind, items, lane)` queues one job per item for the module's `job(job, ctx, core)`
(`job.data` is the item). Lanes and jobs a minute: `dm` 8, `moderation` 25 (roles, kicks, timeouts), `delete` 50,
`send` 30, `other` 60: under camel's caps, with room for direct actions. A job that throws is tried again (3 tries);
"slow down" waits a minute without counting. Use it for anything done to many members.

## Time

An event has 30 s. `core.timeLeft()` is what is left of it (6 s kept back to answer): stop a loop below 3,000 and
continue from a timer or the queue.

## Helpers (from `../core/index.ts`)

- People: `core.isStaff(guild, user)` (a staff role, from /settings' General page, or the owner; needs `roles` or
  `moderation`; set `staff: true` on the module), `hasAnyRole(memberRoles, roles)`,
  `core.cooldown(guild, user, name, ms)` (0: go; else ms left).
- Text: `fitText`, `escapeMarkdown`, `plural`, `formatNumber`, `joinList`, `progressBar`, `fillTemplate("{user}", …)`,
  `userMention`, `channelMention`, `roleMention`, `timestamp`, `parseDuration("2h 30m")`, `formatDuration(ms)`,
  `LIMITS`.
- Layouts: `card({ title, text, color, thumbnail, rows, footer, ephemeral })`, `privately(text)`, `COLORS`,
  `pager(prefix, page, pages)` with `pageOf(customId, prefix)`, `idParts(customId)`, `fitMessage(message)`.
- `core.log(...)` logs with the module's id.

## Rules every module keeps

- Everything is per server: `guild_id` first in every table's primary key; Discord ids as TEXT; values in `?`.
- No `let`, `var` or empty `[]`/`{}`/`Map`/`Set` at a file's top level: each event runs in a fresh sandbox.
- The message handler runs for every message: few queries, no Discord call unless it acts.
