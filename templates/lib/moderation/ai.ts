// The AI check. `judge()` is the one place it is asked: a first pass on the message's text alone (every AI rule that
// applies, one ctx.decide), then, for any rule at or above its `ask` line, a second look with the conversation around
// it (the messages before it in that channel, and the one it replies to). The second look decides: from the rule's
// `act` line it acts, between the lines it asks staff, below them it lets it be. Learned examples ("Not like this")
// go only into the second look, where they matter and cost little. When pre-screening ships (event.screened), the
// first pass moves there; the second look stays here.
//
// The budget: the module can't read what camel charged, so it estimates each call (DECIDE_PRICE) on the cache row;
// the hourly sweep adds them up (ai_spend), for a public bot's cap on one server (AI_DAILY_PER_SERVER). When camel
// says the bot is out of AI, the check tries again every hour and tells staff once per pause.
import type { Ctx, DecisionState, Json, Questions } from "camel-bots";
import { errorText, fitText, isDayBudget } from "../core/index.ts";
import { AI_DAILY_PER_SERVER, AI_TROUBLE, CONTEXT, DECIDE_PRICE, LEARN } from "./config.ts";
import { actLine, askLine, rowOf, saveRow, type Rule, type Server } from "./server.ts";
import { cachedMessage } from "./store.ts";
import type { ModCore } from "./settings.ts";

/** What the AI said of a message: the rule it acts on (or asks about), how sure, and how much it read around it. */
export interface Verdict { rule: Rule; sure: number; act: boolean; before: number }

/** The questions for `rules`: the first pass's, or the second look's (with what staff said was fine). */
export function questionsFor(rules: readonly Rule[], second: boolean): Questions {
  const questions: Questions = {};
  for (const rule of rules) {
    const learned = second ? rule.examples.filter(example => example.at > Date.now() - LEARN.exampleDays * 86_400_000).map(example => `Not like this: '${example.text}'`) : [];
    const no = [rule.criteria.false, ...learned].filter(Boolean).join(" ");
    questions[rule.id] = { type: "noul", instructions: rule.instructions, criteria: { ...(rule.criteria.true ? { true: rule.criteria.true } : {}), ...(no ? { false: no } : {}) } };
  }
  return questions;
}

/** What a call costs, estimated: its characters as tokens, plus the model's own prompt per question. */
export function costOf(state: DecisionState, questions: Questions): number {
  const chars = (typeof state === "string" ? state.length : JSON.stringify(state).length) + JSON.stringify(questions).length;
  return ((chars / 4 + DECIDE_PRICE.perQuestion * Object.keys(questions).length) * DECIDE_PRICE.perMillion) / 1_000_000;
}

const noulOf = (answers: Record<string, unknown> | undefined, id: string) => {
  const answer = answers?.[id] as { noul?: number } | undefined;
  return typeof answer?.noul === "number" && Number.isFinite(answer.noul) ? answer.noul : 0;
};

/** The second look's state: the message, the messages before it in its channel, and what it replies to. */
export async function contextFor(ctx: Ctx, guild: string, message: { id: string; channel: string; user: string; at: number; text: string; replyTo: string }): Promise<{ state: { [key: string]: Json }; before: number }> {
  const rows = await ctx.sql.query<{ user_id: string; text: string }>(
    "select user_id, text from moderation_messages where guild_id = ? and at >= ? and at <= ? and channel_id = ? and message_id != ? order by at desc limit ?",
    guild, message.at - CONTEXT.ms, message.at, message.channel, message.id, CONTEXT.messages);
  const reply = message.replyTo ? await cachedMessage(ctx, guild, message.replyTo) : null;
  const before = rows.reverse().map(row => ({ who: row.user_id === message.user ? "same person" : "someone else", text: row.text }));
  return { state: { message: message.text, before, replyTo: reply?.text ?? null }, before: before.length };
}

/** How the second look's answers come out: the first rule (in list order) it acts on, else the first it asks about. */
export function outcome(rules: readonly Rule[], answers: Record<string, unknown> | undefined, server: Server, before: number): Verdict | null {
  let unsure: Verdict | null = null;
  for (const rule of rules) {
    const sure = noulOf(answers, rule.id);
    if (sure >= actLine(rule, server)) return { rule, sure, act: true, before };
    if (sure >= askLine(rule) && !unsure) unsure = { rule, sure, act: false, before };
  }
  return unsure;
}

/** The first pass's rules near or past their line: those the second look asks again. */
export const nearLine = (rules: readonly Rule[], answers: Record<string, unknown> | undefined) => rules.filter(rule => noulOf(answers, rule.id) >= askLine(rule));

/** A message to judge, and the AI rules that apply where it was posted. */
export type Judging = Parameters<typeof contextFor>[2] & { rules: readonly Rule[] };

/** What judging a message came to. `clean`: the first pass stayed below every rule's ask line (the only time its text is skipped later). */
export interface Judged { verdict: Verdict | null; cost: number; clean: boolean }

/** The cache row's `ai` for a judged message. "done" is the skip: text judged clean here today isn't asked again. */
export const stateOf = (judged: Judged | undefined): string => !judged ? "skipped" : judged.verdict ? "hit" : judged.clean ? "done" : "looked";

/**
 * Judge messages (one inline, or a batch of up to 100): the first pass for all in one ctx.decide { items }, then the
 * second look for those near a line in another. Each one's verdict (null: let be), what it cost and whether it was
 * clean at the first pass (a text the second look cleared in its context, or one whose second look failed, is not
 * clean: said somewhere else it may be a hit); none for one whose first pass failed. Throws as ctx.decide does (the
 * budget used).
 */
export async function judge(ctx: Ctx, server: Server, items: readonly Judging[]): Promise<Map<string, Judged>> {
  const judged = new Map<string, Judged>();
  const firsts = items.map(item => ({ state: item.text, questions: questionsFor(item.rules, false) }));
  const { results } = await ctx.decide({ items: firsts });
  const looks: Array<{ item: Judging; near: Rule[]; state: { [key: string]: Json }; questions: Questions; before: number }> = [];
  for (const [index, item] of items.entries()) {
    const answers = results[index]?.answers;
    if (!answers) continue;
    const near = nearLine(item.rules, answers);
    judged.set(item.id, { verdict: null, cost: costOf(firsts[index]!.state, firsts[index]!.questions), clean: near.length === 0 });
    if (near.length) looks.push({ item, near, questions: questionsFor(near, true), ...(await contextFor(ctx, server.guild, item)) });
  }
  if (!looks.length) return judged;
  const second = await ctx.decide({ items: looks.map(look => ({ state: look.state, questions: look.questions })) });
  for (const [index, look] of looks.entries()) {
    const answers = second.results[index]?.answers;
    const one = judged.get(look.item.id)!;
    one.cost += costOf(look.state, look.questions);
    if (answers) one.verdict = outcome(look.near, answers, server, look.before);
  }
  return judged;
}

// ── The budget ──

// Try again within an hour of a renewal or credit purchase without asking on every message.
const BUDGET_RETRY_MS = 3_600_000;
/** When a server's own daily spending cap resets. */
const nextMidnight = (now = Date.now()) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export interface Spend { day: string; total: number; servers: Record<string, number> }
export const spendOf = (server: Server): Spend => {
  const spend = rowOf<Spend>(server.bot, "ai_spend", { day: "", total: 0, servers: {} });
  return spend.day === today() ? spend : { day: today(), total: 0, servers: {} };
};

/** Whether the bot is out of AI, repeated calls failed, or this server reached its own cap. */
export function aiPaused(server: Server, now = Date.now()): boolean {
  return rowOf<number>(server.bot, "ai_paused_until", 0) > now || rowOf<number>(server.rows, "ai_paused_until", 0) > now;
}

/** Whether the AI is paused because the bot is out of AI. Every server hears of it. */
export const budgetPaused = (server: Server, now = Date.now()) => rowOf<number>(server.bot, "ai_budget_until", 0) > now;

/** A call failed: running out of AI pauses the check for an hour; other failures, 5 in a row, rest it 5 minutes. */
export async function aiFailed(ctx: Ctx, core: ModCore, server: Server, error: unknown): Promise<"budget" | "trouble" | "failed"> {
  const said = errorText(error);
  core.log(`the AI check failed, so a message stays up: ${said}`);
  if (isDayBudget(error, /AI budget/i)) {
    const until = Date.now() + BUDGET_RETRY_MS;
    const words = fitText(said.trim(), 300);
    const why = words && !/[.!?]$/.test(words) ? fitText(words, 299) + "." : words;
    for (const [key, value] of Object.entries({ ai_paused_until: until, ai_budget_until: until, ai_budget_why: why })) {
      server.bot.set(key, value);
      await saveRow(ctx, "", key, value);
    }
    return "budget";
  }
  const failures = Math.max(0, rowOf<number>(server.bot, "ai_failures", 0)) + 1;
  server.bot.set("ai_failures", failures);
  await saveRow(ctx, "", "ai_failures", failures);
  if (failures < AI_TROUBLE.failures) return "failed";
  server.bot.set("ai_paused_until", Date.now() + AI_TROUBLE.pauseMs);
  await saveRow(ctx, "", "ai_paused_until", Date.now() + AI_TROUBLE.pauseMs);
  // -1: no failures since, and the trouble's problem still shown (it goes with the next answer).
  await saveRow(ctx, "", "ai_failures", -1);
  return "trouble";
}

/** A call answered: the failures in a row start over (a write only when there were some). True after a rest for trouble. */
export async function aiAnswered(ctx: Ctx, server: Server): Promise<boolean> {
  const failures = rowOf<number>(server.bot, "ai_failures", 0);
  if (failures === 0) return false;
  server.bot.set("ai_failures", 0);
  await saveRow(ctx, "", "ai_failures", 0);
  return failures < 0;
}

/** The hourly sweep: today's estimated spend, from the cache rows since the last tally; a server past its own cap pauses. */
export async function tallySpend(ctx: Ctx, server: Server): Promise<Spend> {
  const since = rowOf<number>(server.bot, "tally_at", Date.now() - 3_600_000), now = Date.now();
  const rows = await ctx.sql.query<{ guild_id: string; cost: number }>(
    "select guild_id, sum(cost) as cost from moderation_messages where at > ? and at <= ? and cost > 0 group by guild_id", since, now);
  const spend = spendOf(server);
  for (const row of rows) {
    spend.total += row.cost;
    spend.servers[row.guild_id] = (spend.servers[row.guild_id] ?? 0) + row.cost;
    if (AI_DAILY_PER_SERVER > 0 && spend.servers[row.guild_id]! >= AI_DAILY_PER_SERVER) await saveRow(ctx, row.guild_id, "ai_paused_until", nextMidnight());
  }
  await saveRow(ctx, "", "ai_spend", spend);
  await saveRow(ctx, "", "tally_at", now);
  return spend;
}
