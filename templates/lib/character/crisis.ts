// A possible crisis by words: the check for when ctx.decide can't answer (it shares the agent's AI budget, so a used-up
// day fails it too). A message and the phrases (config.ts, CRISIS_WORDS) are read the same way: lowercase, no accents
// or apostrophes, letters and numbers only, a letter said twice or more cut to one ("diiie", "killl"). A phrase ending in
// * is a stem: it matches the start of a word ("suicid*" is suicide, suicidal, suicidas, suicidaires).
import { CRISIS_NOT, CRISIS_WORDS } from "./config.ts";

const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’‘`´]/g, "")
    .replace(/(\p{L})\1+/gu, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The phrases as one pattern: each a whole word or words (a letter or number on either side is no match), or a stem. */
const anyOf = (phrases: readonly string[], flags: string) => {
  const one = (phrase: string) => `${plain(phrase.replace(/\*$/, "")).replace(/ /g, "\\s+")}${phrase.endsWith("*") ? "" : "(?![\\p{L}\\p{N}])"}`;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases.map(one).join("|")})`, flags);
};

const WORDS = anyOf(CRISIS_WORDS, "u");
const NOT = anyOf(CRISIS_NOT, "gu");

/** Whether a message has one of CRISIS_WORDS, leaving out what CRISIS_NOT cuts: a possible crisis. */
export const crisisWords = (text: string): boolean => WORDS.test(plain(text).replace(NOT, " "));
