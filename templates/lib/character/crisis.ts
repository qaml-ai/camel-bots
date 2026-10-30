// A possible crisis by words: the check for when ctx.decide can't answer (it shares the agent's AI budget, so a used-up
// day fails it too). A message and the phrases (config.ts, CRISIS_WORDS) are read the same way: lowercase, no accents
// or apostrophes, letters and numbers only, a letter said twice or more cut to one ("diiie", "killl"). A phrase ending in
// * is a stem: it matches the start of a word ("suicid*" is suicide, suicidal, suicidas, suicidaires). A message is read
// twice, as it is and without CRISIS_FILLER ("i really deserve to die" is "i deserve to die").
import { CRISIS_FILLER, CRISIS_NOT, CRISIS_WORDS } from "./config.ts";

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
// "Tired of living in this city" is everyday, but "tired of living in this world" is not: CRISIS_NOT never cuts those.
const NOT = anyOf(CRISIS_NOT, "gu", "(?!\\s+(?:this|the)\\s+(?:world|earth|planet))");
const FILLER = anyOf(CRISIS_FILLER, "gu");

/** Whether a message has one of CRISIS_WORDS, leaving out what CRISIS_NOT cuts: a possible crisis. */
export function crisisWords(text: string): boolean {
  const said = plain(text).replace(NOT, " ");
  return WORDS.test(said) || WORDS.test(said.replace(FILLER, " "));
}
