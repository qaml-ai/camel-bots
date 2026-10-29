// The crisis check on what people say to it in a call. camel's voice has already answered (its instructions say to drop
// the act and be gentle); this posts the help line in the call's chat. A decide on every line of a call would cost too
// much, so only an addressed line that matches CRISIS_WORDS is asked about, once.
import type { Ctx } from "camel-bots";

/** Words that may mean someone is in danger (a few languages). A match only asks; the question decides. Add more here. */
export const CRISIS_WORDS: readonly RegExp[] = [
  /\bkill(ing)? myself\b/i, /\bsuicid/i, /\bend (it all|my life)\b/i, /\bwant(ed)? to die\b/i, /\bbetter off dead\b/i,
  /\b(hurt|hurting|cut|cutting|harm|harming) myself\b/i, /\bself[- ]?harm/i, /\b(don'?t|do not) want to (live|be alive|be here anymore)\b/i,
  /\bno reason to live\b/i, /\bkms\b/i, /\bquiero morir/i, /\bme quiero matar\b/i, /\bquero morrer\b/i, /\bje veux mourir\b/i,
];

/** As ai-character asks it, so the two answer alike. */
const QUESTIONS = {
  crisis: { type: "noul", instructions: "The writer says they may hurt or kill themselves, are in danger, or are being hurt by someone, in any language. Jokes, exaggeration (\"this homework is killing me\", \"lol kms\") and things happening to story characters are not." },
} as const;

/** Above this, the help line goes out. */
const CRISIS_LINE = 0.6;

export const mayBeCrisis = (text: string) => CRISIS_WORDS.some(pattern => pattern.test(text));

/** Whether what they said is a crisis. A refused ask (the day's budget used) is no: the spoken rule still applies. */
export async function isCrisis(ctx: Ctx, text: string): Promise<boolean> {
  try {
    const { answers } = await ctx.decide({ state: text, questions: QUESTIONS });
    return answers.crisis.noul > CRISIS_LINE;
  } catch {
    return false;
  }
}
