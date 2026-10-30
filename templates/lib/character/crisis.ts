// A possible crisis by words: the check for when ctx.decide can't answer (it shares the agent's AI budget, so a used-up
// day fails it too). A message and the phrases (config.ts, CRISIS_WORDS) are read the same way: lowercase, no accents
// or apostrophes, letters and numbers only, a letter said twice or more cut to one ("diiie", "killl"). A phrase ending in
// * is a stem: it matches the start of a word ("suicid*" is suicide, suicidal, suicidas, suicidaires).
import { CRISIS_NOT, CRISIS_WORDS } from "./config.ts";

const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’‘`´]/g, "")
    .replace(/(\p{L})\1+/gu, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * The phrases as one pattern: each a whole word or words (a letter or number on either side is no match), or a stem. The
 * end-of-word check is written once after all the whole phrases: a copy for each made the pattern take 35 ms to build,
 * which every message event paid at load.
 */
const anyOf = (phrases: readonly string[], flags: string) => {
  const words = (list: readonly string[]) => list.map(phrase => plain(phrase).replace(/ /g, "\\s+")).join("|");
  const whole = phrases.filter(phrase => !phrase.endsWith("*")), stems = phrases.filter(phrase => phrase.endsWith("*")).map(phrase => phrase.slice(0, -1));
  const parts = [...(whole.length ? [`(?:${words(whole)})(?![\\p{L}\\p{N}])`] : []), ...(stems.length ? [words(stems)] : [])];
  // No phrases: a pattern that matches nothing (an empty one would match everywhere).
  return new RegExp(parts.length ? `(?<![\\p{L}\\p{N}])(?:${parts.join("|")})` : "(?!)", flags);
};

const WORDS = anyOf(CRISIS_WORDS, "u");
const NOT = anyOf(CRISIS_NOT, "gu");

/** Whether a message has one of CRISIS_WORDS, leaving out what CRISIS_NOT cuts: a possible crisis. */
export const crisisWords = (text: string): boolean => WORDS.test(plain(text).replace(NOT, " "));
