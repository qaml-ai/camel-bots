# Giveaways

Staff start a timed giveaway with one command. Members press **Join**. At the end time the bot draws winners fairly,
announces them with a ping, and keeps a public record of every draw (Results). A role rule, an account-age gate,
extra entries for chosen roles, rerolls, ending early, cancelling, a claim window that redraws, prize tickets (with
the tickets module) and a staff log come with it, and a role ping when `ROLE_PINGS` is turned on. The spec is
docs/templates/giveaways.md.

## How it works

- **No message handler**: chatting costs this module nothing.
- **Join** (`enter.ts`) is one read (the giveaway with their entry), the rules (`rules.ts`; the member is read only
  when a role rule, time in the server, blocked roles or extra-entry roles need it; account age is read from the user
  id), one insert, one counter update and a private reply. The post's entry count is edited at once while it's quiet,
  else by one `refresh` timer at most every 10 seconds.
- **The end** (`finish.ts`, `runRound`): every draw is a round (1 is the end; a reroll or an unclaimed prize starts
  the next), run in saved steps: draw, post, commit, announce, log. Each run sets its retry first (the `end` timer, 2
  minutes on), stops early when the event is short of time or has picked 100 people (`PICKS_PER_RUN`: a run may make
  only 1,000 platform calls, and a pick costs about 4), and goes on 2 s later. It also stops when Discord says wait
  while it reads someone drawn or edits the post (30 s later, nothing decided for them; after 10 minutes of waiting,
  /settings says so, and it keeps trying), and after 5 failed runs stops and shows `Giveaway #n couldn't finish…` in
  /settings (`/end giveaway:n` tries again). The draw is seeded (`draw.ts`), so a run that has to be redone, or goes on
  after a stop, names the same winners in the same order. A draw of hundreds of picks (most entrants can't win) takes a
  few runs, and the `/end` or `/reroll` that began it answers "ending" or "drawing a new winner". Entries made after
  the end time never count; a late draw says so on the post.
- **The draw** is weighted by entries, nobody twice, and each person drawn is checked again (left the server, lost
  the role, now blocked, too new, below the level): skipped ones are kept, so they're never drawn again and Results
  counts them. After 200 skips in a row (`MAX_SKIPS`; a win starts the count again) it stops, as a deleted role would
  skip everyone, and so it does after 2,000 skips in all in one round (`MAX_ROUND_SKIPS`), which keeps a rule few meet
  from reading thousands of members. A stopped draw says so on the post, in the announcement, in the staff log and in
  a `/reroll` that stops again (never "nobody could win"), and `/reroll` with no member draws for the empty places from
  the people never drawn. Another Discord error reading someone keeps them, and the log says so. A reroll that finds
  nobody else who can win leaves the old winner.
- **Claims** (`claim.ts`): with a claim window, winners press Claim in time or a new winner is drawn, 3 times at
  most. With tickets in the bot, the button opens a prize ticket through `tickets:open` (type `prize`).
- **Ping a role** (setting, off until `ROLE_PINGS = true` in `config.ts`): the start's post pings that role, as its
  first line. The bot can only ping roles the server lets anyone mention (manifest `mentionRoles`), and the Giveaways
  page of /settings says so when it can't tell or the role isn't mentionable. Since `mentionRoles` holds for the whole
  bot, every other message names roles in words (the staff log says "the giveaway's role"), and the post's first send
  leaves the rules' role mentions out: an edit, which never pings, adds them. While it is off (as shipped) the
  setting is hidden, nothing pings, and the server's first giveaway tells its host to mention the role themselves.
- **Copy that names a command** uses `core.command(...)`, so it reads `/end` in a bot of giveaways alone and
  `/giveaway end` once the bot has more.
- **Tidying**: each giveaway's entries go 30 days after its end (its `purge` timer, which ends rerolls). The daily
  sweep (`sweep` in index.ts) catches entries a lost purge left, and deletes giveaways and draws a year old, keeping
  each server's newest so numbers never start over.

## Commands (group `giveaway`, all private)

`start prize duration [winners] [channel] [role] [about]`, `end [giveaway]`, `reroll [giveaway] [member]`,
`cancel [giveaway]` (staff: the owner and General's staff roles, checked in code with `core.isStaff`; their
descriptions start "Staff:"), and `list` (anyone). With `LEVEL_RULE`, `start` has `level`.

## Settings (/settings, Giveaways page)

Giveaway channel, Ping a role (only with `ROLE_PINGS` on), Staff log, Account age to enter (7 days), Time in the
server to enter (0), Roles that can't enter, Roles with extra entries and how many (1), Time to claim a prize (0: no
claiming), Winner message (`{winners}`, `{prize}`, `{host}`).

## Tables (`store.ts`)

`giveaways_giveaways` (one row a giveaway: its post, rules, counters, the draw key, the round and its step),
`giveaways_entries` (who entered, with how many entries, deleted 30 days after the end) and `giveaways_winners`
(everyone drawn, with what happened to them). Add a column with a new migration at the end of `MIGRATIONS`.

## Where to change what

| To change | Edit |
|---|---|
| The words: the post, the replies, the announcement, the log | `TEXT` and `LOG` in `config.ts` (servers change the Winner message in /settings) |
| The look of the post, the announcement, Results, the list | `views.ts` |
| The Join button's label and emoji | `BUTTONS` in `config.ts` |
| Only Manage Server can run giveaways | `index.ts`, in three places. In `COMMANDS`, add `requires: ["manageServer"]` to all four staff commands (`start`, `end`, `reroll` and `cancel`); their descriptions can lose "Staff:" (Discord hides them from members). Drop the `core.isStaff` line in `command`, which guards all four at once. Then change the other `core.isStaff` check, in `interaction` for the Cancel it and Cancel giveaway buttons, to `(await ctx.discord.memberPermissions(guild, event.user.id))?.includes("manageServer")`: buttons have no `requires`, and anyone can send a button's id, so that check stays. It needs `roles: true` in the manifest (servers are then asked for Manage Roles) |
| DM the winners | `GIVEAWAYS_DM = true` in `config.ts` (adds `messages: true`, so servers are asked for Manage Messages) |
| Give winners a role, coins or an item | `onWin` in `prizes.ts` (it says how). A role needs `roles: true` in the manifest and the bot's role above it |
| Entries that cost coins | `joinClick` in `enter.ts`, before `addEntry`: emit `economy:charge` and enter only on `ok` |
| A prize ticket for every winner, without pressing | `onWin` in `prizes.ts`: emit `tickets:open` as `claim.ts` does, with `answer: false` |
| A level to enter | `LEVEL_RULE = true` in `config.ts` (needs leveling in the bot) |
| Different extra entries per role | A map of role to extra in `config.ts`, read in `ticketsFor` in `rules.ts`. Also add the map's roles to `needsMember` there (or a Join won't read the member when only they give extras), and show them in the post's Extra entries line (`runningPost` in `views.ts`) |
| Who may win (no repeat winners, no staff) | `eligible` in `rules.ts`: it has `ctx` (query `giveaways_winners` for recent wins) and `core` (`core.isStaff(guild, user, member.roles)`). Return `{ status: "skipped", reason: "<yours>" }`; the staff log gives an unknown reason a plain line (`skipLine` in `log.ts`) |
| Ping a role when one starts | `ROLE_PINGS = true` in `config.ts` (adds `mentionRoles` and the Ping a role setting), then pick the role in /settings. The role must let anyone mention it |
| Extend a giveaway or fix its prize | A new `edit` command reusing `readEnd` in `start.ts`; setting the `end` timer again moves it |
| Limits (winners, how long, how many at once, the refresh, redraws, tries, skips) | The constants at the top of `config.ts` |

## Typed times

`start`'s `duration` is read by core's typed-time parser (`parseWhen` in `lib/core/when.ts`, re-exported as
`readWhen` by `when.ts`) in the server's time zone: "30m", "2h", "3d", "1h 30m", "in 2 days", "tomorrow 6pm",
"fri 8pm", "2026-12-01 18:00". `readEnd` in `start.ts` turns what it answers into giveaways' words: a bare number asks
for a unit, a time that passed or one too far ahead gets its sentence, a month written as a number gets the parser's
own advice, a repeat ("every day") and anything else unreadable get "I can't read …". Change those there.

## For other modules

Giveaways emits `tickets:open` (a prize ticket, `from: "giveaways"`, `ref: "giveaway:<n>"`) and reads
`core.module("leveling")?.levelOf` (the level rule) and `core.module("tickets")` (whether to offer prize tickets).
It has no `api` and nothing listens to it.
