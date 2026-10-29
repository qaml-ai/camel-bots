// A possible crisis by words: the check used when ctx.decide can't answer. It is billed to the bot's AI budget like the
// agent is, so on a day the budget is used up it fails too, and these phrases (config.ts, CRISIS_WORDS) decide who gets
// the helpline. A message is read the same way as the phrases: lowercase, no accents or apostrophes, letters and
// numbers only, a letter said three times or more cut to one ("diiie").
import { CRISIS_NOT, CRISIS_WORDS } from "./config.ts";

const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’‘`´]/g, "")
    .replace(/(\p{L})\1{2,}/gu, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The phrases as one pattern: each a whole word or words (a letter or number on either side is no match). */
const anyOf = (phrases: readonly string[], flags: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases.map(phrase => plain(phrase).replace(/ /g, "\\s+")).join("|")})(?![\\p{L}\\p{N}])`, flags);

const WORDS = anyOf(CRISIS_WORDS, "u");
const NOT = anyOf(CRISIS_NOT, "gu");

/** Whether a message has one of CRISIS_WORDS, leaving out what CRISIS_NOT cuts: a possible crisis. */
export const crisisWords = (text: string): boolean => WORDS.test(plain(text).replace(NOT, " "));
