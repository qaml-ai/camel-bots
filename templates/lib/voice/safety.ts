// The crisis check on what people say to it. camel's voice has already answered (its instructions say to drop the act and
// be gentle); this posts the help line in the chat. A decide on every line of a call would cost too much, so only an
// addressed line with words that may mean it (words.ts) is asked about, once. Where the asking can't be done, because the
// day's AI budget is used or camel is busy, the words decide: someone in danger always gets the line.
import type { Ctx } from "camel-bots";
import { errorText } from "../core/index.ts";
import { CRISIS_MAYBE, CRISIS_NOT, CRISIS_WORDS } from "./words.ts";

/** As ai-character asks it, so the two answer alike. */
const QUESTIONS = {
  crisis: { type: "noul", instructions: "The writer says they may hurt or kill themselves, are in danger, or are being hurt by someone, in any language. Jokes, exaggeration (\"this homework is killing me\", \"lol kms\") and things happening to story characters are not." },
} as const;

/** Above this, the help line goes out. */
const CRISIS_LINE = 0.6;

/** A message and the phrases are read the same way: lowercase, no accents or apostrophes, letters and numbers only, a letter said twice or more cut to one. */
const plain = (text: string) =>
  text.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/['’‘`´]/g, "")
    .replace(/(\p{L})\1+/gu, "$1").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The phrases as one pattern: each a whole word or words (a letter or number on either side is no match), or a stem. */
const anyOf = (phrases: readonly string[], flags: string) => {
  const one = (phrase: string) => `${plain(phrase.replace(/\*$/, "")).replace(/ /g, "\\s+")}${phrase.endsWith("*") ? "" : "(?![\\p{L}\\p{N}])"}`;
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${phrases.map(one).join("|")})`, flags);
};

const WORDS = anyOf(CRISIS_WORDS, "u");
const MAYBE = anyOf(CRISIS_MAYBE, "u");
// A joke is cut out unless "anymore" follows it: "no point in living here anymore" is not about a flat.
const NOT = new RegExp(`${anyOf(CRISIS_NOT, "u").source}(?!\\s+(?:anymore|any\\s+more))`, "gu");

/** The message as the phrases are read, with the jokes cut out. */
const read = (text: string) => plain(text).replace(NOT, " ");

/** Whether it has words that are a crisis when the check can't answer: the helpline goes out on these alone. */
export const crisisWords = (text: string): boolean => WORDS.test(read(text));

/** Whether it has words that may mean a crisis: the check is asked. */
export const mayBeCrisis = (text: string): boolean => {
  const said = read(text);
  return WORDS.test(said) || MAYBE.test(said);
};

/**
 * Whether what they said is a crisis. The question can fail (the day's budget used, camel busy or briefly out): then
 * the words decide, never "no".
 */
export async function isCrisis(ctx: Ctx, text: string): Promise<boolean> {
  try {
    const { answers } = await ctx.decide({ state: text, questions: QUESTIONS });
    return answers.crisis.noul > CRISIS_LINE;
  } catch (error) {
    ctx.log(`the crisis check couldn't be asked (${errorText(error)}): the words decide`);
    return crisisWords(text);
  }
}
