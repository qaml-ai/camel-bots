// A possible crisis by words: the check for when ctx.decide can't answer (its own daily allowance and the bot's
// normal budget can both run out). Copied from the AI character's crisis.ts, since modules don't import each other; the one change is
// that a game's slash command is left out ("/kill myself"). A message and the phrases (config.ts, CRISIS_WORDS) are read
// the same way: lowercase, no accents or apostrophes, letters and numbers only, a letter said twice or more cut to one
// ("diiie", "killl"). A phrase ending in * is a stem: it matches the start of a word ("suicid*" is suicide, suicidal,
// suicidas, suicidaires). A message is read twice, as it is and without CRISIS_FILLER ("i really deserve to die" is "i
// deserve to die").
import { CRISIS_FILLER, CRISIS_NOT, CRISIS_NOT_LIVING, CRISIS_WORDS } from "./config.ts";

const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’‘`´]/g, "")
    .replace(/(\p{L})\1+/gu, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The phrases as one pattern: each a whole word or words (a letter or number on either side is no match), or a stem. The
 * end-of-word check is written once after all the whole phrases: a copy for each made the pattern take 35 ms to build,
 * which every message event paid at load. `after` is a check that must also hold after a match.
 */
const anyOf = (phrases: readonly string[], flags: string, after = "") => {
  const words = (list: readonly string[]) => list.map(phrase => plain(phrase).replace(/ /g, "\\s+")).join("|");
  const whole = phrases.filter(phrase => !phrase.endsWith("*")), stems = phrases.filter(phrase => phrase.endsWith("*")).map(phrase => phrase.slice(0, -1));
  const parts = [...(whole.length ? [`(?:${words(whole)})(?![\\p{L}\\p{N}])`] : []), ...(stems.length ? [words(stems)] : [])];
  // No phrases: a pattern that matches nothing (an empty one would match everywhere).
  return new RegExp(parts.length ? `(?<![\\p{L}\\p{N}])(?:${parts.join("|")})${after}` : "(?!)", flags);
};

const WORDS = anyOf(CRISIS_WORDS, "u");
const NOT = anyOf(CRISIS_NOT, "gu");
// "Tired of living in this city" is everyday, but "tired of living in this world", "this cruel world" or "here on earth" is
// not: CRISIS_NOT_LIVING never cuts those (the world, earth or planet, after an in, on or at, with this, the or our and up
// to two words before it, or alone).
const NOT_LIVING = anyOf(CRISIS_NOT_LIVING, "gu", "(?!\\s+(?:(?:in|on|at)\\s+)?(?:(?:this|the|our)\\s+(?:\\p{L}+\\s+){0,2})?(?:world|earth|planet)(?![\\p{L}\\p{N}]))");
const FILLER = anyOf(CRISIS_FILLER, "gu");
/** A slash command at the start of a word ("type /kill myself", "/suicide"): a game's, not a person's. */
const COMMAND = /(^|\s)\/\p{L}+/gu;

/** Whether a message has one of CRISIS_WORDS, leaving out what CRISIS_NOT and CRISIS_NOT_LIVING cut: a possible crisis. */
export function crisisWords(text: string): boolean {
  // Each reading cuts after its own fillers are gone or kept: "tired of literally living with my parents" is cut once
  // "literally" is left out, and is no match as it stands.
  const said = plain(text.replace(COMMAND, "$1"));
  const read = (words: string) => WORDS.test(words.replace(NOT, " ").replace(NOT_LIVING, " "));
  return read(said) || read(said.replace(FILLER, " "));
}
