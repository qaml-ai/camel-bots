# Counting

A counting channel: members count up from 1, one number a message, taking turns. A wrong number starts the count again
unless the channel has a save (one every 100 numbers, 3 at most). The same number twice within 2 s is a tie, not a
mistake. Before calling a mistake the bot reads the last 50 messages once (`lookBack` in `rules.ts`): numbers it missed
count, a deleted last count is replaced, an edited one costs nobody the count, and when it was far behind it takes the
number as the count. Spec: docs/templates/games.md 5.11.

## Commands (group `count`; a bot of counting alone has them without the group)

- `stats`: the count, the best run and the top counters.
- `restore number` (Manage Server, private): set where the count is (anyone may count next).

## Settings (/settings, Counting page)

Counting channel (Off until picked; picking it posts how counting works there), Count twice in a row, A wrong number
(start again, or ignore), Saves, React to right numbers.

## Where to change what

- **Count by 2s, allow math, count in words**: `nextNumber` and `parseCount` in `rules.ts`.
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
queries and one reaction. A would-be mistake adds one read of the channel's history, at most every 10 s.

Permissions: `history` (the look-back). Without Read Message History there, /settings says so and a wrong number is a
mistake as before.
