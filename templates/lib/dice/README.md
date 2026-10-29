# Dice

Dice rolls with notation, coin flips and random picks, each answered publicly with a do-again button anyone may press
(once every 2 seconds a person). No tables, no settings, no message handler. Spec: docs/templates/games.md 5.12.

## Commands (group `fun`; a bot of dice alone has them without the group)

- `roll [dice]`: `d20` (when empty), `2d6+3`, `4d6kh3` (keep the highest 3), `2d20kl1` (the lowest), `adv`, `dis`,
  terms joined by + or -. Dropped dice show struck through; a lone d20's 20 and 1 get a word.
- `coinflip`: heads or tails. (Not `flip`: economy's betting game has that name.)
- `pick options`: one of a comma-separated list, 25 at most.

## Where to change what

- **Limits and notation** (most dice, most sides, words like `adv`): `notation.ts` (MAX_DICE, MAX_SIDES, SHORTCUTS).
- **Every word**: `copy.ts`.
- **Private rolls**: a `private` boolean option on `roll` in `index.ts`, and `ephemeral: true` on the reply.
- **An 8-ball, rock paper scissors**: a new command in `index.ts` with a fixed list of answers in our own words.
- **The do-again cooldown**: AGAIN_COOLDOWN_MS in `index.ts`.

Dice reads no messages, so it adds nothing to a busy server's message traffic.
