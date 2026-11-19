// Every word dice says, in one place: change the voice or translate here. Names and anything people typed come in
// escaped already (index.ts's `echo`). PAGE is the dashboard's (page.tsx, dashboard.ts).
import { formatNumber as n } from "../core/index.ts";

const rolls = (count: number) => `${n(count)} ${count === 1 ? "roll" : "rolls"}`;

export const COPY = {
  rolledOne: (name: string, shown: string, total: number) => `🎲 ${name} rolled a ${shown} and got **${n(total)}**.`,
  rolled: (name: string, shown: string, total: number, dice: string) => `🎲 ${name} rolled ${shown} and got **${n(total)}**${dice ? ` (${dice})` : ""}.`,
  /** A saved roll by its name: "🎲 Rowan rolled **fireball** (8d6) and got **27** (3 + 5 + …)." */
  rolledSaved: (name: string, saved: string, notation: string, total: number, dice: string) => `🎲 ${name} rolled **${saved}** (${notation}) and got **${n(total)}**${dice ? ` (${dice})` : ""}.`,
  natural20: " Natural 20!",
  natural1: " Ouch, a 1.",
  cantRoll: (text: string) => `I can't roll “${text}”. Try something like d20, 2d6 or 3d8+2.`,
  /** The same, in a server that has saved rolls: where to find their names. */
  cantRollSaved: (text: string, list: string) => `I can't roll “${text}”. Try something like d20, 2d6 or 3d8+2, or a saved roll from ${list}.`,
  tooMany: "That's too many dice. Roll up to 100 dice with up to 1,000 sides.",
  flipped: (name: string, heads: boolean) => `🪙 ${name} flipped a coin. **${heads ? "Heads" : "Tails"}.**`,
  picked: (option: string) => `🤔 I pick **${option}**.`,
  pickTooFew: "Give me two or more options, split by commas.",
  pickTooMany: "That's too many options. 25 at most.",
  wait: "One moment. Try again in a second.",
  rollAgain: "Roll again",
  flipAgain: "Flip again",
  pickAgain: "Pick again",
  /** /fun rolls: the server's saved rolls, in a list to pick from. */
  savedList: (count: number) => `📜 **${count === 1 ? "1 saved roll" : `${count} saved rolls`}.** Pick one to roll it here for everyone to see.`,
  pickSaved: "Pick a saved roll",
  /** A saved roll's line in that list: its roll, then its note. */
  savedLine: (notation: string, note: string) => (note ? `${notation} · ${note}` : notation),
  noSaved: "There are no saved rolls here yet. Staff can add them on the bot's page at bots.camelai.com.",
  savedGone: (list: string) => `That saved roll is gone. ${list} shows the ones there are now.`,
};

// ── The dashboard ──

export const PAGE = {
  /**
   * Recent rolls, one row each, in Discord's markdown: what was rolled and what came up, the total bold as the reply has
   * it. `roll` reads as the reply says it ("a d20", "2d6+3"); a saved roll's name comes escaped.
   */
  rolled: (roll: string, total: number) => `Rolled ${roll} and got **${n(total)}**.`,
  rolledSaved: (saved: string, notation: string, total: number) => `Rolled **${saved}** (${notation}) and got **${n(total)}**.`,
  flipped: (heads: boolean) => `Flipped a coin. **${heads ? "Heads" : "Tails"}**.`,
  natural20: "Natural 20",
  natural1: "Natural 1",
  /** Someone whose name wasn't kept. */
  someone: "Member",
  /** The Saved rolls tab's first line, with the commands as this bot has them. */
  help: (roll: string, list: string) => `Players roll a saved roll by typing its name, like ${roll} fireball, or by picking it from ${list}.`,
  /** Under the tiles while the natural 20s one counts any: who rolled the last one, and how long ago (`ago`). */
  lastTwenty: (name: string, ago: string) => `${name} rolled the last natural 20, ${ago}.`,
  ago: (ms: number) => {
    const unit = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"} ago`;
    if (ms < 60_000) return "just now";
    if (ms < 3_600_000) return unit(Math.floor(ms / 60_000), "minute");
    if (ms < 86_400_000) return unit(Math.floor(ms / 3_600_000), "hour");
    return unit(Math.floor(ms / 86_400_000), "day");
  },
  /** The chart's days, under its "this month" title: "12" (a month's name too was cut short past the 9th). */
  day: (day: number) => String(day),

  /** Saving the list. */
  saved: (count: number) => (count ? `Saved ${rolls(count)}.` : "Saved. There are no saved rolls now."),
  badName: (row: number) => `The name in row ${row} can only have letters, numbers, - and _, with no spaces. 24 characters at most.`,
  nameIsDice: (name: string) => `“${name}” reads as dice, so it can't be a name. Pick another, like attack.`,
  nameTwice: (name: string) => `“${name}” is in the list twice. Give each saved roll its own name.`,
  badDice: (name: string) => `The bot can't read the roll for “${name}”. Write it like 8d6, 2d6+3, 4d6kh3 or adv.`,
  bigDice: (name: string) => `The roll for “${name}” has too many dice. Use up to 100 dice with up to 1,000 sides.`,
  longDice: (name: string) => `The roll for “${name}” is too long to save. Keep it to 40 characters.`,
  tooManySaved: "A server can have 25 saved rolls at most. Remove one to add another.",
  /** Someone saved the list after this page read it: saving now would drop their changes. */
  savedChanged: "Someone changed the saved rolls since you opened this. Reload to see them, then save again.",

  /** Try a roll: only the person who pressed sees it. `dice` is what came up, "" for a roll of too many to list. */
  tried: (roll: string, total: number, dice: string, natural: string) => `You rolled ${roll} and got ${n(total)}${dice ? ` (${dice})` : ""}.${natural}`,
  /** Dice a keep left out, after the ones that count: "4 + 5 + 6; the 2 doesn't count". */
  notCounted: (kept: string, dropped: readonly number[]) => `${kept}; the ${dropped.length === 1 ? `${dropped[0]} doesn't` : `${dropped.slice(0, -1).join(", ")} and ${dropped.at(-1)} don't`} count`,
  /** A saved roll as Try a roll names it: "fireball (8d6)". */
  savedRoll: (name: string, notation: string) => `${name} (${notation})`,
  tryBad: "The bot can't read that roll. Write it like 8d6, 2d6+3, 4d6kh3 or adv.",
  /** A name-shaped word in a server with saved rolls, none of them called that. */
  tryNotSaved: (name: string) => `“${name}” isn't a saved roll here. Check its name in the list above, or write a roll like 8d6.`,
  tryBig: COPY.tooMany,

  cleared: "Roll history cleared. Saved rolls stay.",
  reload: "That didn't work. Reload the page and try again.",
};
