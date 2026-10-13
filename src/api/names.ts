/**
 * One name per bot: its @handle, which on Camel's app is also its slash command (`/mochi`). Its owner picks it for a
 * bot on Camel's app; a bot under its own Discord app takes its app's name, made into a handle here. A bot's name is
 * unique among its owner's bots (Bots enforces it: there is nothing in the database).
 */

import { RESERVED_NAMES, knownName } from "../discord/index.ts";

const MAX = 32;
/** A bot's id: `b` and 16 hex digits. No name may look like one (the approved tools take ids, and only ids). */
export const BOT_ID_SHAPE = /^b[0-9a-f]{16}$/;
const trimDashes = (name: string) => name.replace(/^[-_]+|[-_]+$/g, "");

/**
 * A handle made from a Discord app's name: accents dropped, lowercase, anything else but letters, digits, - and _ a
 * dash, at most 32 characters. "Dicey Bot" is dicey-bot, "Café Olé" cafe-ole, "Mr. Fox 🦊" mr-fox; a name with nothing
 * left ("ナビ") is bot, and a reserved one gets -bot (Camel is camel-bot).
 */
export function nameFromApp(appName: string): string {
  const slug = trimDashes(appName.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-{2,}/g, "-"));
  const name = trimDashes(slug.slice(0, MAX)) || "bot";
  // A reserved name, or one shaped like a bot's id ("B0000000000000000"), gets -bot.
  return RESERVED_NAMES.has(name) || BOT_ID_SHAPE.test(name) ? `${name}-bot` : name;
}

/** Words a name made up from a description leaves out: ones about bots in general, and filler. */
const FILLER = new Set(["bot", "bots", "discord", "app", "the", "and", "for", "our", "that", "with", "this", "your", "you", "can", "who", "when", "from", "into"]);

/**
 * A name made up from what a bot does (its description), for one nobody named: its first two words that say something
 * ("Roll dice for our game" is roll-dice), else the next two, else one, as a handle (`nameFromApp`), and never a known
 * one (a popular bot's, Discord's or camel's own, which a new name can't be: "Giveaway bot for our server" isn't
 * giveaway-bot). "bot" when nothing is left.
 */
export function nameFromWords(text: string): string {
  const words = text.split(/\s+/).map(word => word.replace(/[^\p{L}\p{N}_-]/gu, "")).filter(word => word.length > 2 && !FILLER.has(word.toLowerCase()));
  for (const candidate of [...words.slice(1).map((word, i) => `${words[i]} ${word}`), ...words]) {
    const name = nameFromApp(candidate);
    if (name !== "bot" && !knownName(name)) return name;
  }
  return "bot";
}

/** `base-<n>`, with `base` cut so it stays within 32 characters. */
function numbered(base: string, n: number): string {
  const suffix = `-${n}`;
  return `${base.slice(0, MAX - suffix.length).replace(/[-_]+$/, "")}${suffix}`;
}

/** `base` when none of `taken` (the owner's other bots' names) is it; otherwise the first free `base-2`, `base-3`, … */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(numbered(base, n))) return numbered(base, n);
}

/** Whether `name` is `base` or one `uniqueName` makes from it (`base-2`, …): a bot keeps it when its app is renamed. */
export function isNameFrom(name: string, base: string): boolean {
  if (name === base) return true;
  const n = /-([1-9]\d{0,5})$/.exec(name)?.[1];
  return n !== undefined && Number(n) >= 2 && name === numbered(base, Number(n));
}
