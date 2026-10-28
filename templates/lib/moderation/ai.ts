// The AI check: AI_RULES (config.ts) asked of messages in one ctx.decide call, each rule's answer as 0 to 1. It takes a
// list of messages and gives a verdict for each, although automod judges one message at a time today: a bot handles
// its events one at a time across all its servers, and at about 0.3 s a decide, judging in the message event caps a
// bot near 3 messages a second. This is the one place to change when judging moves to batches (`{ items }` takes 100
// states at once) or out of the message event.
import type { Ctx, DecisionAnswer, DecisionQuestion } from "camel-bots";
import { AI_RULES } from "./config.ts";

export type AiRule = keyof typeof AI_RULES;
/** How sure the AI is (0 to 1) that a message breaks each rule, and the rule it is surest of. */
export interface Verdict { rule: AiRule; score: number; scores: Record<AiRule, number> }

const RULES = Object.keys(AI_RULES) as AiRule[];

/** A verdict for each text, in order (null where the AI gave none). Throws as ctx.decide does (the AI budget used up). */
export async function judge(ctx: Ctx, texts: readonly string[]): Promise<Array<Verdict | null>> {
  if (!texts.length) return [];
  const { results } = await ctx.decide({ items: texts.map(text => ({ state: text, questions: AI_RULES })) });
  return results.map(result => {
    if (!result.answers) return null;
    const answers = result.answers as Partial<Record<AiRule, DecisionAnswer>>;
    const scores = Object.fromEntries(RULES.map(rule => [rule, share(AI_RULES[rule], answers[rule])])) as Record<AiRule, number>;
    const rule = RULES.reduce((best, next) => (scores[next] > scores[best] ? next : best));
    return { rule, score: scores[rule], scores };
  });
}

/** An answer as 0 to 1: a `noul`'s probability, a `score`'s level by its place on the scale (the top level is 1). */
export function share(question: DecisionQuestion, answer: DecisionAnswer | undefined): number {
  let value = 0;
  if (answer?.type === "noul") value = answer.noul;
  else if (answer?.type === "score" && question.type === "score") value = answer.score / Math.max(1, question.criteria.length - 1);
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
