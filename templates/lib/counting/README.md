# Counting

A counting channel: members count up from 1, one number a message, taking turns. A wrong number starts the count again
unless the channel has a save (one every 100 numbers, 3 at most). The same number twice within 2 s is a tie, not a
mistake. Before calling a mistake the bot reads the last 50 messages once (`lookBack` in `rules.ts`): numbers it missed
count, a deleted last count is replaced, an edited one forgives one number that follows what it says now (and is then
forgotten), and when it was far behind it takes the number as the count. A number no newer than the last count was
seen already and is not judged again (`guard_id` in the channel's row, kept even after an edited count is forgotten). A wrong number at 0 is a ❌ and nothing more. Spec: docs/templates/games.md 5.11.

The count is written first. The reaction or reply comes after and is best effort (`softly` in `count.ts`): a refused one
(the 200 actions cap, a 5xx, a deleted message) is logged and never undoes the count; no Add Reactions or no Send Messages shows on the
Counting page, each as its own problem. A look-back that camel was too busy to read neither counts nor calls the number wrong.

## Commands (group `count`; a bot of counting alone has them without the group)

- `stats`: the count, the best run and the top counters.
- `restore number` (Manage Server, private): set where the count is (anyone may count next).

## Settings (/settings, Counting page)

Counting channel (Off until picked; picking it posts how counting works there), Count twice in a row, A wrong number
(start again, or ignore), Saves, React to right numbers.

## Dashboard (`page.tsx`, `dashboard.ts`, words in `PAGE` in `copy.ts`)

`page.tsx` is a bot's `ui/counting.tsx`. Server managers open it (`access="guildAdmin"`, live refresh, and every
handler needs `manageServer`). With no channel picked it shows Start counting. With a channel it shows the count,
best run, saves when they apply, how many people have counted, progress to the best, and the newest problem.
The three tabs are **Rules** (four switches, the channel, Move counting and Turn counting off), **Counters** (search
by name, most numbers or most mistakes), and **Fix the count** (Set the count and Start again from 1).

Who sees what: server managers can read it, as can the bot's owner and editors where core allows their reads. Every
action checks Manage Server fresh from Discord, including for the owner and editors. Picking a channel also checks
the presser's View Channel and Send Messages there, fresh, and that it is a text channel in this server. A failed
permission read refuses the action. Turning counting off keeps every channel's count and the server's leaderboard;
choosing a channel again resumes its count. A channel never used before starts from 1.

Data (read-only, filtered to `who.guild.id`; fields that don't apply are left out, never null):

- `counting_overview`: no args. `setup channel? current best saves people runs chasing turns resets
  saves_setting saves_locked react saves_on next_line best_line saves_line people_line record_line last_line?
  saves_hint problem_line? set_line`. `people` counts members with at least one right number, and `runs` counts
  resets. `turns` is the opposite of the twice-in-a-row setting. Saves only work with resets; the switch is disabled
  otherwise, with words saying why. Reads use `findChannel`, never create a row, and make no Discord calls (the page draws the channel
  from its id). `problem_line` is the newest of `core.problems`, mapped by purpose to its own PAGE words, never
  passing core's text or the detail through.
- `counting_people`: optional `page` (from 1), `limit` (25 at most), `q` (a literal name search), `order` (`counts`,
  the default, or `mistakes`). Returns `rows` and `total`. Each row has `id user_id place name avatar counts mistakes
  right`; `right` is a fraction from 0 to 1, drawn as a percentage. `place` is the real rank in this sort among all counters, also while `q` searches (`q` is cut to 100 characters).
  Names are plain and cut to 80 characters; avatars are Discord's default pictures. Lists include members with any
  right numbers or mistakes, ordered by the chosen total descending, then name and user id. No Discord calls.

Methods (all need Manage Server on every press and return `{ done }` in plain words):

- `counting_rule`: `rule` (`turns`, `resets`, `saves`, `react`) and `on` (boolean). Matches the twice-in-a-row,
  on-mistake, saves and reactions settings, through `core.setSetting` and the same `settingsChanged` hook as the
  Discord panel. Turning saves on while wrong numbers are ignored is refused. Existing intro cards stay as posted.
- `counting_channel`: `counting_channel` (a text channel id, or `""` for off; the picker's name carries the module id, as
  the compiler needs; `core.checkSettingIn` checks it is a text channel of this server, even from a picker Field, and a listing it can't
  read answers `PAGE.channelRead` in plain words; then the method reads the caller's View Channel and Send Messages there). The page's off button sends `off: true` alone. Missing both, or sending both, is refused.
  Matches picking or clearing the channel in settings. The same channel is refused; a new choice calls the shared
  `settingsChanged` path and `postIntro` in `count.ts`, including the existing retry timer when Discord is busy.
  If the intro could not be posted, the setting stays saved and the done words say that it is waiting or failed.
- `counting_set`: `number` (a whole number from 0 to 10,000,000). Matches `/count restore`, through `restoreCount`
  in `count.ts`. A missing channel or invalid number is refused. Anyone can count next. The best never goes down;
  a higher count becomes the new best. Setting 0 leaves the best, saves, reset total and leaderboard intact.

Safe to change: the words in `PAGE`, labels, order, icons, which tabs show, and how the declared fields are presented.
Keep the handler names, inputs and answer fields: a bot may keep an older customised page while its module updates.
Keep the server filters, fresh permission checks, text-channel checks, plain-name cleaning and the filter that maps
results to PAGE words. Change count rules in `rules.ts` and the shared functions, so Discord and the page still agree.
The data handlers stay read-only. No history or per-member detail page is kept here.

## Where to change what

- **Count by 2s, allow math, count in words**: `nextNumber` and `parseCount` in `rules.ts`. The copy says the number a
  count starts from (`nextNumber(0)`) wherever it says "1".
- **A count that never resets**: the `onMistake` default "ignore" in `settings.ts`.
- **Saves, ties, the look-back**: SAVE_EVERY, SAVES_MAX, TIE_MS, LOOKBACK_FROM, LOOKBACK_EVERY_MS, BEHIND_MAX in `rules.ts`.
- **What a mistake does** (a timeout for whoever breaks the count): `mistake` in `count.ts`, with `moderation: true`
  in `index.ts`'s manifest, a staff check, and a setting for the length (servers are then asked for moderation).
- **Every word**: `copy.ts`. The intro's sentences follow the settings (`introText` in `count.ts`).
- **Forget a member's stats**: a `count forget member` command deleting their `counting_members` row.

## Tables (`store.ts`)

`counting_channels` (one row a channel: the count, the last counter and message id, the best, saves, runs) and
`counting_members` (name, numbers counted, mistakes). No message text is kept.

## Costs

Talk and other channels cost nothing (the channel is in the settings core read already). A counted number costs three
queries and one reaction. A would-be mistake adds one read of the channel's history, at most every 10 s. Three blank messages in a row (stickers
count as text; polls don't) read the channel's last 25 messages once: if anyone's text is there, the bot can read, and
nothing is said.

Permissions: `history` (the look-back). Without Read Message
History there, /settings says so and a wrong number is a mistake as before.
