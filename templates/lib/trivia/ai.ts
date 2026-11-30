// The AI's parts (games.md 8.5): checking a topic (ctx.decide), writing questions on it (ctx.ai, only in timers, 7 at a
// time) and checking each one four ways by code and six by ctx.decide before it may play; and judging typed answers
// that code couldn't settle (one ctx.decide call for a question's pending guesses). The prompts are in config.ts.
import type { Ctx } from "camel-bots";
import { isDayBudget, errorText, fillTemplate } from "../core/index.ts";
import { AI_BATCH, CHECK_THRESHOLDS, CHECKS, JUDGE, JUDGE_RIGHT, TOPIC_CHECK, TOPIC_OK, WRITER_ASK, WRITER_PROMPT } from "./config.ts";
import { normalize } from "./judge.ts";
import type { Difficulty, NewQuestion } from "./questions.ts";

/** Older platforms' words when the AI budget runs out (a live bot's, a preview's, and the service's own cap). */
const BUDGET = /AI budget|daily limit|spending limit/i;
/** Decisions that won't come back soon (not set up, or a request camel refused as wrong): no point asking again and again. */
const DOWN = /is not available|request was refused/i;

/**
 * Why an AI call failed: "budget" (the bot is out of AI and each new round checks again), "down" (won't come back soon) or
 * "busy" (slow down, briefly out, a hiccup: ask again soon, and never read it as an answer).
 */
export function aiTrouble(error: unknown): "budget" | "busy" | "down" {
  const said = errorText(error);
  return isDayBudget(error, BUDGET) ? "budget" : DOWN.test(said) ? "down" : "busy";
}

/** Whether a topic is fine to write about; "busy" or "budget" when the check couldn't run (never read as fine). */
export async function topicIsFine(ctx: Ctx, topic: string): Promise<boolean | "busy" | "budget" | "down"> {
  try {
    const { answers } = await ctx.decide({ state: { topic }, questions: TOPIC_CHECK });
    return answers.fine.noul >= TOPIC_OK;
  } catch (error) {
    return aiTrouble(error);
  }
}

/** An AI question that passed every check, ready for the cache. */
export type Written = NewQuestion & { d: Difficulty; why: string };

/** Words that date a question: it must stay right for years. */
const DATED = /\b(currently|as of|this year|latest|newest|recent|recently|now)\b/i;
const NOT_OPTIONS = /^(all|none) of the above$|^both\b/i;

/**
 * Write a batch on `topic` and keep what passes: code checks first (lengths, three distinct wrong options, no "all of
 * the above", the answer not in the question, no dated words, a real difficulty, not a question already known), then
 * the six AI checks. Throws when ctx.ai or ctx.decide do (the budget, no answer in time).
 */
export async function writeQuestions(ctx: Ctx, topic: string, language: string, known: ReadonlySet<string>, mix: Readonly<Record<Difficulty, number>>): Promise<Written[]> {
  const prompt = fillTemplate(WRITER_ASK, { topic, count: AI_BATCH, e: mix.e, m: mix.m, h: mix.h });
  const answer = await ctx.ai({ system: fillTemplate(WRITER_PROMPT, { language }), prompt, json: true });
  const raw = (answer.json as { qs?: unknown } | undefined)?.qs;
  const seen = new Set(known);
  const passed: Written[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const written = codeChecked(item, seen);
    if (written) passed.push(written);
  }
  if (!passed.length) return [];
  const { results } = await ctx.decide({
    items: passed.map(item => ({ state: { topic, question: item.question, answer: item.answer, wrong: item.wrong, alsoRight: item.also }, questions: CHECKS })),
  });
  return passed.filter((_, index) => {
    const answers = results[index]?.answers;
    return answers !== undefined && (Object.keys(CHECKS) as Array<keyof typeof CHECKS>).every(check => answers[check].noul >= CHECK_THRESHOLDS[check]);
  });
}

/** One written question, if its shape and words pass the code checks (and it isn't one already seen: `seen` grows). */
function codeChecked(item: unknown, seen: Set<string>): Written | null {
  const q = item as { q?: unknown; a?: unknown; also?: unknown; w?: unknown; d?: unknown; why?: unknown };
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string").map(entry => entry.trim()) : []);
  const question = typeof q.q === "string" ? q.q.trim() : "", answer = typeof q.a === "string" ? q.a.trim() : "";
  const wrong = strings(q.w), also = strings(q.also).filter(Boolean).slice(0, 5);
  const why = typeof q.why === "string" ? q.why.trim().slice(0, 120) : "";
  const options = [answer, ...wrong];
  const thisYear = new Date().getUTCFullYear();
  const fails = [
    question.length < 10 || question.length > 250,
    options.some(option => option.length < 1 || option.length > 60),
    wrong.length !== 3 || new Set(options.map(normalize)).size !== 4,
    options.some(option => NOT_OPTIONS.test(option)),
    answer.length >= 4 && normalize(question).includes(normalize(answer)),
    DATED.test(`${question} ${answer}`) || new RegExp(`\\b(${thisYear}|${thisYear - 1})\\b`).test(question),
    q.d !== "e" && q.d !== "m" && q.d !== "h",
    seen.has(normalize(question)),
  ];
  if (fails.some(Boolean)) return null;
  seen.add(normalize(question));
  return { question, answer, also, wrong, category: "", d: q.d as Difficulty, why };
}

/** A typed guess for the AI to judge. */
export interface Guess { question: string; answer: string; also: readonly string[]; guess: string }

/** Whether each guess names the right answer, in one ctx.decide call. Throws when ctx.decide does. */
export async function judgeGuesses(ctx: Ctx, guesses: readonly Guess[], language: string): Promise<boolean[]> {
  if (!guesses.length) return [];
  const { results } = await ctx.decide({
    items: guesses.map(guess => ({
      state: { question: guess.question, answer: guess.answer, otherRightAnswers: [...guess.also], guess: guess.guess, language },
      questions: JUDGE,
    })),
  });
  return guesses.map((_, index) => (results[index]?.answers?.right.noul ?? 0) >= JUDGE_RIGHT);
}
