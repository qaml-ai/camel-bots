# Dice

Dice rolls with notation, coin flips and random picks, each answered publicly with a do-again button anyone may press
(once every 2 seconds a person). Staff save the server's usual rolls on the dashboard page (`fireball` = `8d6`), and
players roll one by its name. The last 200 rolls and coin flips, and counts by day and by player, are kept for the page.
No tables, no settings, no message handler: everything is in `ctx.kv`. Spec: docs/templates/games.md 5.12.

## Commands (group `fun`; a bot of dice alone has them without the group)

- `roll [dice]`: `d20` (when empty), `2d6+3`, `4d6kh3` (keep the highest 3), `2d20kl1` (the lowest), `adv`, `dis`,
  terms joined by + or -, or a saved roll's name (`roll fireball`: "🎲 Rowan rolled **fireball** (8d6) and got **27** …").
  Dropped dice show struck through; a lone d20's 20 and 1 get a word.
- `rolls`: the server's saved rolls, privately, in a select. Picking one rolls it in public, in the picker's name, with
  the do-again cooldown.
- `coinflip`: heads or tails. (Not `flip`: economy's betting game has that name.)
- `pick options`: one of a comma-separated list, 25 at most.

## What it keeps (`store.ts`, all in `ctx.kv`)

Every key carries the server's id (from the event, or the page's `who.guild.id`), so legacy bots on one database keep
servers apart. Each value is small, because every event's changed rows go to the bot's log.

- `dice:saved:<guild>`: `{ rolls: [{ name, dice, note?, by, at }] }`, 25 at most, in the page's order. `dice` is the
  notation as the bot writes it (`parseNotation`), 40 characters at most (it rides in the do-again button). A name is
  1 to 24 of `a-z 0-9 - _` and never reads as dice (`d20`, `adv`).
- `dice:log:<guild>:<0..8>`: the history, 9 keys of 25 entries (225 kept, the page shows the newest 200):
  `{ i, u, n, at }` (sequence, user id, display name, time) and either `{ x, t, s?, f? }` (notation, total, saved name,
  natural 20 or 1) or `{ c: "h" | "t" }` for a coin flip. Picks are never kept (they hold typed text).
- `dice:stats:<guild>`: `{ n, month, days, l20? }`: how many were logged, the month of the last, per local day (40
  days) `{ r, n20, n1, c }`, and who rolled the last natural 20 and when (`{ n, at }`).
- `dice:people:<guild>:<YYYY-MM>:<0..15>`: this month's players, 16 keys of 20 (`{ n, a?, r, n20, n1, last }` by user
  id). Past 20 in a key the least recent is dropped, so a server with more than about 320 players this month shows the
  most recent ones. A new month's first roll deletes the old month's keys.

A roll is logged after its reply, in one `ctx.sql.transaction` (it covers `ctx.kv`, which runs on the same database),
and a failure there is only a warning in the logs: the roll was already answered. A logged roll reads 3 keys and
writes 3 (its log key, the stats, its player's key), about 2 to 4 KB in all on a busy server
(`tests/templates-dice-page-scale.test.ts` prints it). A bot's events run one at a time, so counts are exact. Days
follow `core.timezone`: the server's time zone when another module in the bot shows it in /settings (trivia does, in
the games combo), else UTC. Dice doesn't set `timezone: true`, so a bot of dice alone has no /settings.

Dice sends no DMs and kicks or bans no one, so Camel's app rules (docs/operations/camel-app-rules.md) never refuse it.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/dice.tsx`, titled Dice, `order={32}` (after trivia and counting in the games combo). Server
managers open it (`access="guildAdmin"`; every handler needs `manageServer`, asked of Discord fresh on each press). No
handler calls Discord. Four tiles (Rolls, Natural 20s and Natural 1s in the last 7 days, Saved rolls of 25), a line
under them while there's a natural 20 in those days ("Dorian rolled the last natural 20, 3 days ago."; a tile's hint
was cut short on a phone), then three tabs:

- **Saved rolls**: a line saying how players use them (`help_line`, with the commands as this bot names them), a Table
  of the saved rolls (Name, Roll, Note), a closed fold right under it, Add or change saved rolls, holding the one Form
  with a list of rows and one Save, and Try a roll (notation or a saved roll's name; only the person who pressed sees it).
  Every member sees a saved roll's note beside it in /rolls, and the Note field says so.
- **Recent rolls**: the last 200 rolls and coin flips as message rows (the saved roll's name and the total bold, as the
  reply has them), newest first, 25 a page, with a Show filter and a search, and Clear roll history (red, shown while
  there is history, asks first and names what goes). They come from every channel, private ones too (an entry keeps no
  channel), and the line under the list says so.
- **This month**: a chart of rolls a day this month (natural 20s green, natural 1s orange, the rest), and Players this
  month, most natural 20s first.

Names and notes reach the page without control, bidi or zero-width characters, Discord markup (mentions, timestamps,
command pills) or bare ids of 15 digits or more (`clean` in `store.ts`, applied again as values are read).

Data (read only; a field that doesn't apply is left out, never null):

- `dice_overview`: no args. `week n20 n1` (the last 7 local days), `saved_count`, `saved` (`[{ name, dice, note? }]`,
  the Form's default), `saved_rows` (the same with `id`, the Table's), `saved_version` (the list's version, which the
  Form sends back to Save; `savedVersion` in `store.ts`), `days` (`[{ id, day, other, n20, n1 }]` for this
  month's days so far, `day` the day's number, `[]` when none had a roll), `help_line`, `history` (rolls and coin flips
  kept since the last clear; left out at 0, which hides Clear roll history), `n20_line` (who rolled the last natural 20
  and how long ago, while the natural 20s tile counts any; from the stats key's `l20`).
- `dice_rolls`: `q` (a name, a saved roll's name or a notation), `show` (all, n20, n1, coin), `page`, `limit` (25, 50
  at most). `rows` (`id name avatar at what tag? tone?`; `what` is Discord markdown, a saved name escaped) and `total`.
- `dice_people`: `q` (a name), `page`, `limit`. `rows` (`id name avatar rolls n20 n1 last`) and `total`.

Methods (each `needs: ["manageServer"]`, answers `{ done }`; none takes a Discord action):

- `dice_save`: `dice_rolls` (`[{ name, dice, note? }]`, the whole list in order) and `version` (the overview's
  `saved_version` as the page read it). Refused when the stored list's version is another, so a stale tab never drops
  rolls someone saved since ("Someone changed the saved rolls since you opened this. Reload to see them, then save
  again."). Checks every row (`checkSaved`: names, notation, 25 at most), then replaces the list. The rolls
  `/roll <name>` and `/rolls` use.
- `dice_try`: `dice_roll` (notation, or a saved roll's name as `/roll` takes one). Rolls it with the same parser and
  limits as `/roll`, and only answers. Nothing is posted or kept.
- `dice_clear`: no args. Deletes the history, the day counts and the player counts. Saved rolls stay.

Safe to change: the page's layout and words (`PAGE`), how many rows a page shows, the tiles' window. Not safe: the
data and method names and their fields (released pages read them), the kv keys and value shapes (existing bots'
data), `needs` (only grows), and the 40-character notation limit (do-again buttons carry it).

## Where to change what

- **Limits and notation** (most dice, most sides, words like `adv`): `notation.ts` (MAX_DICE, MAX_SIDES, SHORTCUTS).
- **How much is kept** (200 rolls, 25 saved, 40 days, players a month): the constants at the top of `store.ts`.
- **Every word**: `copy.ts` (`COPY` for Discord, `PAGE` for the dashboard).
- **Private rolls**: a `private` boolean option on `roll` in `index.ts`, and `ephemeral: true` on the reply.
- **An 8-ball, rock paper scissors**: a new command in `index.ts` with a fixed list of answers in our own words.
- **The do-again cooldown**: AGAIN_COOLDOWN_MS in `index.ts`.
- **What the replies say back of what people typed** (a name, a roll it can't read, a pick's option): `echo` in `index.ts`,
  with SHOW_TEXT (40 characters) and SHOW_OPTION (100). It breaks @everyone, @here and role mentions with a zero-width
  space, keeps member mentions in a pick, and escapes the rest. A roll of more than 30 dice or terms shows its total alone.

Dice reads no messages, so it adds nothing to a busy server's message traffic.
