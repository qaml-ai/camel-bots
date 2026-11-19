# lib/core: how this bot's modules work

This bot is modules (`lib/<module>/`) put together by `compose([...])` in `bot.ts`. Core gives them one manifest, one
handler per kind of event, `/settings` and `/help`, and the helpers below. It is the bot's own code: change it when
needed, but every module relies on it, so keep its functions' shapes. Its version is `CORE_VERSION` (`version.ts`, 7).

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
  on: { "verification:verified": async (data, ctx, core) => { /* greet data.user */ } },
});
```

Handlers (all optional) get `(event, ctx, core)`: `message` (every module in order, until one returns `STOP`),
`command` (its commands, by group and name), `interaction` (customIds starting `<id>:`, and its commands' forms),
`timer`, `job`, `schedule` (its manifest schedules), `agent`, `reaction`, `member`, `messageEdited`, `messageDeleted`,
`voice`, `boost`, `audit`, `speech`, `authorized`, `recording`, `presence`, `twitch`, `feed`, `erlc` (each heard by
every module that has one), `webhook` (its own hooks, named `<id>` or `<id>-…`), `tools`, `ui` (its dashboard page, below); and the hooks `panelText(guild)` (lines on its
/settings page), `settingsChanged(guild, changed)`, `recheck(guild, purpose)` and `sweep(sweep)`, below. Manifest flags
(`mentionRoles`, `manageRoles`, `presence`, `robloxRanks`…) are OR'd across modules; `twitch` channels and events are
joined, so a twitch handler checks `event.action` and whether the channel is one it wants; `feeds` are joined (a feed
handler keeps to its own URLs); `erlc` names one key secret for the bot and joins the log kinds.

- **Each module's part of an event runs alone, in its own transaction** (a message handler, a timer, a job, a bus
  listener, a hook): a throw undoes that module's writes, is logged with its id and counted, and the other modules go
  on. Its own `ctx.sql.transaction` calls nest inside (savepoints). A command or click that throws gets a private
  "Something went wrong" and the event fails (all its writes undone), as without compose.
- **Failures show.** /settings says "Leveling failed 3 times today (last …, in its message): <the error>" on the
  module's page (on the first page for a module with none), and the logs have the details.
- Commands are named by group and name: two modules may each have a `setup` in their own group (`event.group` says
  which). compose refuses one group and name used twice, naming both modules. `COMMAND_NAMES` in compose.ts is the
  naming policy: `"single-flat"` (now: a bot of one template module, `custom` aside, gets its commands without the
  group; adding a second template module groups them, so tell the owner the new names), or `"grouped"` (always).
  Either way a module sees its own group on `event.group`.
- **This bot's own code** (what no template does) is a module too: `defineModule({ id: "custom", ... })` in bot.ts
  or its own file, listed last in `compose([...])`.

### Flags a module sets

- `staff: true`: it calls `core.isStaff`, so /settings' General page shows the staff roles.
- `timezone: true`: it reads `core.timezone`, so the General page shows the server's time zone.
- `firstAgent: true`: its first agent is the bot's first, the voice persona camel's calls use (one module at most).
- In its `manifest`: `messageEvents: "addressed"` when its message handler only acts on messages addressed to the bot.
  compose then skips it for every other message, and when every module with a message handler says so, the bot asks
  camel for only those (the rest never become events). `dmChat: true` sends the Chat in DMs button's default
  customId (`dm`) to its `interaction`.

## The bus, and reading other modules

Modules never import each other. They meet in `events.ts`, which lists every event, what listeners answer, and what
each module lets others read; a module that emits or exposes something new adds its lines there.

- `await core.emit("tickets:open", data)` runs every module's `on["tickets:open"]` in compose order, in this event and
  its transaction, each with its own core. It returns the listeners' answers in order (those that answered nothing
  left out): `const [answer] = await core.emit(...)`. Fire and forget is just `await core.emit(...)`. A listener that
  throws is undone, logged and counted; the emitter and the others go on. Names are `<module>:<what happened>`; data
  names its `guild`. Listeners may emit in turn, 3 deep.
- `core.module("leveling")` is that module's `api` for this event, or null when it isn't in the bot (or is off). A
  module declares it as `api(ctx, core) { return { levelOf: … } }`, made with its own core, so it reads its own
  settings. Reads only: changes go through the bus.

## Migrations

`migrations` is a list of SQL statements, run once each, in order, by the first event that sees them (core keeps
what ran in `core_migrations`: one query per event). Never edit or reorder one that ran: add a new one
(`alter table greeter_seen add column at integer not null default 0`). A module whose migration fails is off (its
handlers don't run, the logs say why) until it is fixed; the rest of the bot works.

## A module's dashboard page

A module may have a page, `ui/<module id>.tsx` (a bot's pages are flat files in `ui/`). What the page reads and does
is the module's `ui`. compose makes every module's into `bot.ui`, and a bot with a module page exports it in bot.ts:
`export const ui = bot.ui satisfies Ui;` (`Ui` from "camel-bots").

```ts
ui: {
  data: {        // what the page reads: bot.data("greeter_seen")
    seen: {
      needs: ["manageServer"],     // the Discord permissions to run it, all of them; [] is anyone in the server
      empty: { rows: [] },         // what the page gets before the module's tables exist
      output: { type: "object", required: ["rows"], additionalProperties: false, properties: { rows: { type: "array", items: {
        type: "object", required: ["member"], additionalProperties: false, properties: { member: { type: "string" } },
      } } } },
      async run(args, who, ctx, core) {
        return { rows: await ctx.sql.query("select user_id as member from greeter_seen where guild_id = ?", who.guild.id) };
      },
    },
  },
  methods: {     // what the page does: bot.method("greeter_forget")
    forget: {
      needs: ["manageServer"],
      input: { type: "object", required: ["member"], additionalProperties: false, properties: { member: { type: "string" } } },
      async run(args, who, ctx, core) {
        await ctx.sql.exec("delete from greeter_seen where guild_id = ? and user_id = ?", who.guild.id, String(args.member));
      },
    },
  },
},
```

- **Names carry the module's id**: `seen` is the bot's `greeter_seen` (a `-` in the id becomes `_`). Two modules whose
  names come out the same is an error that names both.
- **`who` is camel's own record of the call, never what the page sent**: `who.guild` (the server the page is open
  for), `who.user` (the person using it), `who.channel` and `who.preview`. Keep every read and write to
  `who.guild.id`. An input can't take an argument named like the server or that person (`guild_id`, `user`, `actor`…):
  name someone acted on `member` or `target`.
- `who.refuse(words)` stops the handler and undoes its database writes. Use plain words for the person (200 characters
  at most), never an error's message.
- **`needs` is checked before `run`.** A method (an action) is checked on every call against what the person holds
  in that server as Discord has it at that moment, the bot's owner too: owning or editing the bot is not a permission
  to act, and someone who isn't in the server can do nothing. A read (data) goes by what camel already knows of the
  person where that is enough, with no call to Discord: the bot's owner and editors read everything (they can read
  the bot's rows anyway), a server manager reads what needs only Manage Server, and anyone reads what needs nothing.
  Any other read is asked from Discord. So a page whose reads need `["manageServer"]` opens without asking Discord,
  and each press asks once.
  `await who.can("ban")` asks about more inside `run` (Discord is asked once per call, and nothing is kept for the
  next). In a read, `who.can("manageServer")` for someone camel calls a manager is yes and for someone it calls a
  member is no, both asking nothing: camel read them in that server for the call. A member just made a manager reads
  as a member until camel reads them again. Methods and the bot's owner and editors still ask.
  `needs` takes no manifest flag: camel lets a page call read its own caller's permissions in its own server, so a
  page-only module never asks for Manage Roles (`who.can` reads no channel). Read in one of the server's channels,
  it still needs a server reached by a public link to have allowed roles or moderation: a module that filters by
  channel hides there what it can't check. Reading anyone else's (`core.mayActOn`, `memberPermissions` of a
  member) still takes `roles: true` or `moderation: true`. In the builder's preview there is no Discord to ask: the
  owner and a manager pass, a member passes only `needs: []`.
- **Data only reads.** It runs no migration and can't write, send or change settings. While the module's tables aren't
  there (a bot that has had no event since the module was added), the page gets `empty` and `run` isn't called: give
  `empty` the shape `output` declares, with nothing in it. A page never says nothing when there is something: once
  the tables exist and are behind the module's code (no event since an update), the read is refused with "Getting
  this ready. Try again in a moment." until the bot's next event brings them up. A method runs as a tool does, with
  every module's tables brought up to date first.
- **Keep it small**: a bot has 32 page data and 32 page methods for all its modules and its own pages. A module has 4
  data and 5 methods at most (moderation, the flagship, 5 and 7).

## Settings

Per server. Kinds: `channel`, `channels`, `role`, `roles` (ids, null or [] when none), `toggle`, `number` (`min`,
`max`, `integer`), `text` (`max`), `choice` (`choices: { value: "what it means" }`), `duration` (ms; people type
"10m", "2h", "1d"), `timezone` (an IANA zone; people type "Europe/London" or a city). Each has `label` and `help`;
channel and role ones may say what `empty` means.

- `await core.settings(guild)` gives every value, typed, with defaults (one query per event for all modules).
- `await core.setSetting(guild, key, value)` changes one (a module's own command, say).
- `core.checkSetting(key, value)` checks one of the module's own as /settings does, for a page's settings method:
  `{ ok: true, value }` (clean, ready for `setSetting`) or `{ ok: false, words }` (one sentence for the person, saying
  what it takes: "Daily limit takes a whole number from 1 to 10.", the same as /settings' form says). An unknown key
  is a no, never a throw. A string for a number, a time, a text or a time zone is read
  as the form reads what people type (empty is the default, "10m" is ten minutes). It checks the shape only (a
  channel or a role is any id) and asks Discord nothing.
- `await core.checkSettingIn(guild, key, value)` is `checkSetting`, and for a channel or role setting a read of the
  server: each id is that server's, a channel the bot can see and of the setting's `channelTypes` (Discord's pickers in
  /settings only offer those). Ids the setting holds already are taken without a read, so saving a list again costs
  nothing. New ones are looked up in one `listChannels` or `listRoles`; one that isn't listed (a thread: listChannels
  has none) is read on its own, one at a time, stopping at the first miss: `getChannel` (which needs `channels` or
  `manageChannels`, so without either a new thread is refused), or `getRole` where listRoles is refused. Never
  @everyone, nor a bot's or an integration's own role (managed, which listRoles and getRole both say), as the role
  picker offers. A page's settings method (with `needs: ["manageServer"]`) saves every channel or role id with it,
  from a picker Field or not, once per save, never in a data read. The page API checks a picker Field's value only
  for a method one of the bot's pages offers, and a bot can have a module's methods without its page. Give a picker
  Field (`<Field type="channel">` or `type="role"`) the setting's kinds or fewer, never more. After either check,
  call `setSetting` for each key and the module's own `settingsChanged(guild, keys, ctx, core)`, as /settings does.
- `await core.checkIdsIn(guild, "channel" | "role", ids, options?)` (core 7) checks ids that aren't a setting's, such
  as a module's own table's (a position's roles), with checkSettingIn's reads and rules: each is this server's, read
  in one listing, then each it lacks alone, stopping at the first miss. None is held, so every id is read, and it
  takes 25 at most ("Pick at most 25 roles."). Options: `channelTypes` for channels; for roles `everyone` (only
  `true` lets @everyone in) and `managed` (`"refuse"`, the default, or `"allow"`: a bot's or an integration's own
  role, such as Server Booster, passes). It gives `{ ok: true }` or `{ ok: false, words }`, one sentence saying why
  ("That role belongs to a bot or an integration, so it can't be picked here."). Roles to give or take: the
  defaults. Roles to apply or review with:
  `{ managed: "allow" }`. As checkSettingIn: in a page's method, once per save, never in a data read.
- `/settings` (Manage Server, private) shows a page per module: pickers start on the current values, toggles flip,
  numbers, times and text open a form. Problems (below) show at the top of their module's page with a Recheck button.
  Every click, select and form submit checks `event.permissions` for Manage Server or Administrator; missing
  permissions are refused. Once a change is saved (or a Recheck ran), the modules' hooks may have changed Discord, so
  a panel that can't be drawn again (Discord busy, or any error) never fails the event and undoes the save: the
  person gets "Your change to **…** is saved. The page shows it next time." instead (after a Recheck, its own words).
- **General** (core's page) holds what the whole server shares, shown when a module uses it: the staff roles
  (`core.staffRoles(guild)`) and the time zone (`await core.timezone(guild)`, "UTC" until set; staff pick one of 25
  common zones, each with its time now, or type any zone or city). A module's own setup may set them with
  `await core.setGeneral(guild, "timezone" | "staffRoles", value)` (checked as /settings checks it; every other
  module's settingsChanged hears it): call it only for staff. Those hooks may have changed Discord (a staff channel's
  overwrites), so once it returns, a card that can't be drawn again must not fail the event: catch it and say the
  change is saved, as /settings and moderation's setup do. On a page, check the value first with
  `await core.checkSettingIn(guild, "staffRoles" | "timezone", value)`, which checks General's own setting for a
  module with `staff: true` or `timezone: true` (a module's own setting of that name is checked instead).
- `hidden(guild, ctx, core)` on a module: the keys of its settings /settings leaves out in that server, unused there
  (tickets' FAQ channel while the help desk is in the bot: `core.module("helpdesk") ? ["faqChannel"] : []`).
- `settingsChanged(guild, changed, ctx, core)` runs after staff change settings in /settings: `changed` is the keys of
  its own that changed, or General's (`"core.timezone"`, `"core.staffRoles"`), which every module hears. Re-arm a
  daily timer for the new time zone, edit a posted panel, let new staff into a channel. Not after `core.setSetting`
  (the module made that change itself).

## Posting, and problems

`await core.post({ guild, channel, purpose: "level-up" }, message)` sends to a channel a server chose. It never throws
for Discord's refusals: it returns `{ ok: true, id }` or `{ ok: false, problem, text }`. It fits the message to
Discord's limits (2,000 characters, embeds', a layout's 4,000) and leaves empty parts out. After 3 refusals in a row
to the same channel (not added there, no permission, deleted) it stops trying there, once more every 6 hours, and
shows why in /settings. `problem: "busy"` is Discord or camel saying wait (a rate limit, or a backlog, where a
background event's Discord calls fail fast): nothing is counted, and the module may try again later (a timer).
`await core.problem(guild, purpose, text)` shows a problem of the module's own (`null` clears).
`await core.problems(guild)` reads the module's own in that server for a page, as `{ purpose, kind, text, at, channel }`
rows, newest first, one per purpose, from the server's database and the shared one: never read core's tables by SQL.
It makes no Discord call. `text` is plain words, with no Discord markup and no channel's name: a channel is "the
channel", and `channel` is its id when the problem is about one (left out otherwise). Show it with `format="channel"`,
which names it only to a viewer who may see it. `kind` is post()'s (`not_added`, `no_permission`, `no_access`, `gone`,
`invalid`, `other`); core.problem's is `other`.

**Recheck** on a problem clears post()'s stop for that purpose, then runs the module's `recheck(guild, purpose, ctx,
core)`: resume what it paused (a post schedule). The text it returns is shown.

## Timers

`await core.timers.set({ guild, kind, key, when, data, sooner })` runs the module's `timer(timer, ctx, core)` at `when`
(a Date, or a delay in ms: over a year throws, since that is a deadline passed as a number, `Date.now() + ms`: pass
`new Date(deadline)`). Setting the same kind and key again moves it; `sooner: true` only moves it earlier (a debounce
a stream of changes can't keep pushing back, or arming a daily timer once). `core.timers.cancel({ guild, kind, key })`.

- Any number, across servers, on one alarm (`core:timer`): never use `ctx.schedule` in a module.
- A timer runs once. One whose handler throws has its writes undone (a retry it set too) and runs again 30 s, 1, 2
  and 4 minutes later (`timer.tries` says how many failed), then is dropped with a problem on the module's /settings
  page. So make a handler safe to run twice: check the state it acts on first. One that hits Discord's or camel's
  "wait" (busy) runs again 30 s later, uncounted.
- An alarm starts due timers for 8 s or 600 platform calls (below), oldest first, then the rest go on a second
  later: keep each handler to one thing (well under a second or two, a dozen calls or so), so a burst never holds the
  bot's other events up. Judge by `timer.due`, not `Date.now()`: in a preview, fire the `core:timer` schedule by hand
  and timers due by its time run early.
- If the write that sets a failed timer to run again can't be made, core logs that and drops the timer; the other
  timers still run.

## The sweep

`sweep(sweep, ctx, core)` runs hourly for every module that has one. New server-storage bots use a
`core:server-sweep` alarm in each server and the `core:sweep` manifest schedule for shared work. Legacy bots use
that manifest schedule for their single database (a bot has 25 manifest schedules in all). `sweep.daily` is true on the first one of each UTC day. Tidy up, delete old rows, catch what a
timer missed, across every server (its tables have `guild_id`). A sweep cut short goes on a second later: core runs
each module's sweep in turn while the run has time and has made under 600 platform calls, and the modules left go on
from a core timer. A sweep over many rows checks `core.callsLeft()` as well as `core.timeLeft()`.

## The queue

`await core.queue.add(guild, kind, items, lane)` queues one job per item for the module's `job(job, ctx, core)`
(`job.data` is the item). Lanes and jobs a minute: `dm` 8, `moderation` 25 (roles, kicks, timeouts), `delete` 50,
`send` 30, `other` 60: under camel's caps, with room for direct actions. A job runs in its own transaction; one that
throws is tried again (3 tries, then dropped and counted). "Slow down" and rate limits wait a minute without counting,
a backlog's fail-fast 15 s. Use it for anything done to many members. A drain runs jobs for 8 s or until 600 platform
calls, the rest a second later: keep each job to a few calls.

## Raid mode

One per server, shared by every module (`core.raid`). Verification starts it from presses and joins, moderation from
message waves; welcome, the AI modules and tickets go quiet while it is on.

- `await core.raid.get(guild)`: `{ since, until, by, reason }` or null. Read with the settings: free after
  `core.settings` in the same event.
- `await core.raid.start(guild, { by, reason, ms, force })`: `"started"` (emits `raid:started`), `"extended"` (on
  already: kept on at least `ms` from now), or `"held"` (staff ended one in the last hour; `force` starts it anyway:
  the signs are twice the line, or a person asked). `ms` 5 minutes to 24 hours, 30 minutes by default. `by` is a
  module's id or a person's.
- `await core.raid.end(guild, by)`: false when it wasn't on. Emits `raid:ended`, and holds it off for an hour.
- It ends by itself when its time is up (a core timer): `raid:ended` with `quiet: true`, no hold.

## Time

An event has 30 s. `core.timeLeft()` is what is left of it (6 s kept back to answer): stop a loop below 3,000 and
continue from a timer or the queue.

## Platform calls

An event may make 200 Discord actions, and a read such as `core.member` counts, so a loop over members stops well before that.

An event may make 1,000 platform calls, and past that it fails with "Codemode tool call limit exceeded" and every write
it made is undone. Every `ctx.sql` query or exec, Discord call, `ctx.ai`, `ctx.decide`, `ctx.fetch`, agent send, and so
on is one call (a transaction is two: its begin and commit; `ctx.log` and `ctx.secrets` are none). A loop that makes a
dozen calls a turn gets there in under 85 turns. `core.callsLeft()` is how many an event may still make (core keeps the
last 100 for retrying a failure, setting the alarm and answering).

**A loop over many rows or members stops early and goes on in a timer.** Check `core.callsLeft()` as `core.timeLeft()`
is checked, below what one more turn costs plus a margin, save where it got to, set a timer a second out
(`core.timers.set({ guild, kind, key, when: 1_000, data: { after } })`) and return. A big batch of one call is better:
`json_each` for many rows in one statement, `ctx.decide` for many items.

```ts
for (const row of rows) {
  if (core.callsLeft() < 150 || core.timeLeft() < 3_000) {
    await core.timers.set({ guild, kind: "scan", key: "next", when: 1_000, data: { after: row.id } });
    return;
  }
  await handle(row);   // up to 100 calls
}
```

Core does the same between the items it runs from one alarm: due timers, queue jobs and the sweep's modules start no
more once the run has made 600 calls (or run 8 s), and the rest wait for the next alarm, a second later. So a timer
or job starts with 300 or more calls left. One handler of its own that needs more than that stops itself with
`callsLeft()`. Listeners of an emitted event are part of their emitter's item and always run, unless the event has
used its calls: then the bus skips the rest of them, logs it and lets the emitter finish.

Times in a zone (`time.ts`; the sandbox's V8 has ICU time zones): `zonedParts(at, zone)` (the wall clock there),
`zonedTime({ year, month, day, hour, minute }, zone)` (when it happens: a skipped time moves forward by the gap, a
doubled one is the first), `localDate(at, zone)` ("today" there), `nextRepeat(repeat, after, zone)` (daily,
weekdays, weekly on days, every other week, monthly on a day, every N hours: the same local time across daylight
saving), `canonicalZone(typed)`.

Typed times (`when.ts`): `parseWhen(text, now, zone, { ampm, time })` reads what people type, in English, as a `When`
(`{ at, zone, repeat?, ambiguous?: "ampm", length? }`) or a `WhenError` (`{ error, text, suggest? }`). Check with
`"error" in result`.

- From now: `in 10 minutes`, `10m`, `in an hour`, `in 1h 30m`, `2 hours and 30 minutes`. A clock time: `5pm`,
  `at 17:00`, `8.30`, `noon`, and the 24-hour `9h`, `20h`, `20h30` (`1h`-`4h` alone, or `in 9h`, are from now): today
  if ahead, else tomorrow. A day: `tomorrow 9am`, `tonight` (8 PM), `fri 8pm`, `nov 15`, `15/11`, `2026-11-15 18:00`,
  `the 20th` (9:00, or `time`, when none is given). A date more than a month gone means next year's (`jan 5` in
  November); `the 31st` is the next month that has one.
- Repeats, as wall-clock times in the zone: `every day 9am` (`everyday`), `weekdays 8:30`, `every mon and thu 7pm` (or
  `mon and thu 7pm`), `fridays`, `every 2 weeks fri 8pm` (`every other week`, `biweekly`), `every 2 days 9am`, `every
  month on the 1st`, `every 6 hours` and `every hour` (anchored at the first time). `starting feb 15` (or `tomorrow`)
  sets the first one. Show the next one after that with `nextRepeat(when.repeat, when.at, when.zone)`.
- A zone in the text wins over `zone`: `9am EST` (New York's clock), `21:00 CET`, `9am UTC+2`, `9am london`.
- A length, for events: `fri 8pm for 3h`, `sat 2-5pm`, `8pm until 11pm`.
- An hour 1-11 with no am or pm (`at 7`) sets `ambiguous: "ampm"`. `ampm` says how to read it: `"soon"` (the default)
  takes the sooner, `"am"` reads it as written (posts, mostly mornings), `"pm"` adds 12 (game nights). Offer the other
  reading by parsing again with the other choice.
- `error`: `"unknown"` (can't tell), `"past"` (`suggest`: a day or a year later), `"month"` (`11/12`: write the month as
  a word), `"far"` (over a year), `"often"` (repeats more than hourly). `text` is a plain sentence for each.

## Helpers (from `../core/index.ts`)

- People: `core.member(guild, user)` (fetchMember, read once per event however many modules ask; `{ fresh: true }`
  after changing their roles), `core.isStaff(guild, user, roles?)` (a staff role or the owner),
  `core.mayActOn(guild, actor, target, verb)` (null, or why not: not themselves, never the owner, else by the order of
  roles; needs `roles` or `moderation`), `core.staffRoles(guild)`, `hasAnyRole(memberRoles, roles)`,
  `core.cooldown(guild, user, name, ms)` (0: go; else ms left). Reading a member needs no manifest flag.
- Other modules: `core.module(id)` is its api or null; `core.has(id)` is whether it is in the bot at all (for a setting
  shown only beside it, when it has no api).
- Commands in copy: `core.command("end")` is one of the module's own commands as people type it after `/`:
  "mochi end" on the shared app, "end" on its own app. With two modules it keeps its group: "mochi giveaway end" or
  "giveaway end". Write "/" + it, never a fixed "giveaway end".
- Errors: `isBusy(error)` is true for a Discord or camel call that threw because it was slowed down or briefly out:
  stop, save nothing that depends on it, and let a retry (a timer, the queue) try again. Never treat it as "no" or
  "unchecked". `isDayBudget(error, fallbackRegex)` uses `error.limit` first and the regex only on older platforms
  without that field; `"turn"` is never the day. `classifyRefusal(text)` says why Discord refused a post.
  `kickBanLimit(error)` is, for a kick or ban camel refused because a bot on Camel's app has used its kicks and bans
  for now, the words for staff, with the numbers camel's refusal gives ("This bot has used its kicks and bans for now.
  Bots on Camel's app can do N an hour and M a day. Try again later."); null for any other error. Every kick and ban
  a module makes says these words where it says what was done. It is no wait: don't retry it from the queue.
- Pings: `mentionRoles` from any module makes every module's role mentions ping. The per-message alternative is
  `pingRoles: [roleId]`, with `<@&roleId>` in the text; it needs no capability and supports mentionable roles on
  personas too. Leave `mentionRoles` off to use selected pings. Existing modules still use their manifest flags:
  mention a role only where a ping is meant; logs and cards name the role in words, or put the mention in an embed
  (embeds never ping).
- Text: `fitText`, `escapeMarkdown`, `plural`, `formatNumber`, `joinList`, `progressBar`, `fillTemplate("{user}", …)`,
  `userMention`, `channelMention`, `roleMention`, `timestamp`, `parseDuration("2h 30m")`, `formatDuration(ms)`,
  `LIMITS`.
- Layouts: `card({ title, text, color, thumbnail, rows, footer, ephemeral })`, `privately(text)`, `COLORS`,
  `pager(prefix, page, pages)` with `pageOf(customId, prefix)`, `idParts(customId)`, `fitMessage(message)`.
- `core.timeLeft()` and `core.callsLeft()` are what an event has left to work with, in ms and in platform calls.
- `core.id` is the module's id; `core.log(...)` logs with it.
- `core.eventGuild` is the server of the event the handler runs in, or null: a message's, command's or click's server, a
  page call's (the page's), a bus listener's (its emitter's event's); an alarm's (timers, queue items, the sweep) with
  `storage: "server"` is that server's own work (`core:server-sweep` too), and null with one database for every server;
  `core:sweep`, a DM, a webhook or a feed is null. It says where the event is, never whose data a call names.

## Rules every module keeps

- Everything is per server: `guild_id` first in every table's primary key; Discord ids as TEXT; values in `?`.
- No `let`, `var` or empty `[]`/`{}`/`Map`/`Set` at a file's top level: each event runs in a fresh sandbox.
- The message handler runs for every message: few queries, no Discord call unless it acts.
- A loop over many rows or members checks `core.callsLeft()` (and `core.timeLeft()`) and goes on in a timer.


## Storage

New template starts use `compose(modules, { storage: "server" })` in `bot.ts`. Keep that option when
changing the bot. Module updates leave `bot.ts` alone so an existing bot's data is never moved by an update.

`ctx.sql` and `ctx.kv` belong to the event's server. A DM, webhook, feed or manifest schedule has no
server and uses the shared store instead. Module migrations run independently in each database;
never combine the modules' lists into `manifest.migrations`. `sharedMigrations` on a module creates
only its deliberately shared tables. A server event's core helpers reject a different server id.

Sweeps have one hourly alarm per server, as well as the shared sweep for global work. A page uses the
selected server's database. Page data handlers stay read-only.

Streams keep follow and delivery state in `ctx.shared`; settings stay in each server, with the
stream delivery settings mirrored for global notifications. Character and economy data stay in
the current server. Character DMs have their own memory, without notes from other servers.
Moderation case records stay in their server; a small shared receipt and inbox carry a member's DM
appeal to it. The server checks the case and current settings before accepting the appeal, then
notifies the member. No full case record is copied to the shared store.
