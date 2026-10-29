// The AI check. `judge()` is the one place it is asked: a first pass on the message's text alone (every AI rule that
// applies, one ctx.decide), then, for any rule at or above its `ask` line, a second look with the conversation around
// it (the messages before it in that channel, and the one it replies to). The second look decides: from the rule's
// `act` line it acts, between the lines it asks staff, below them it lets it be. Learned examples ("Not like this")
// go only into the second look, where they matter and cost little. When pre-screening ships (event.screened), the
// first pass moves there; the second look stays here.
//
// The budget: the module can't read what camel charged, so it estimates each call (DECIDE_PRICE) on the cache row;
// the hourly sweep adds them up (ai_spend). Near the day's budget it checks only riskier messages; when camel says the
// budget is used, it pauses until midnight UTC and tells staff once.
import type { Ctx, DecisionState, Json, Questions } from "camel-bots";
import { errorText } from "../core/index.ts";
import { AI_BUDGET_USD, AI_DAILY_PER_SERVER, AI_SAVE_AT, AI_TROUBLE, CONTEXT, DECIDE_PRICE, LEARN, RISKY_ACCOUNT_MS } from "./config.ts";
import { actLine, askLine, rowOf, saveRow, type Rule, type Server } from "./server.ts";
import { cachedMessage } from "./store.ts";
import { hasLinkOrMention, youngerThan } from "./checks.ts";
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

/** Judge one message inline: its verdict (or null) and what it cost. Throws as ctx.decide does. */
export async function judge(ctx: Ctx, server: Server, rules: readonly Rule[], message: Parameters<typeof contextFor>[2]): Promise<{ verdict: Verdict | null; cost: number }> {
  const first = questionsFor(rules, false);
  const { answers } = await ctx.decide({ state: message.text, questions: first });
  let cost = costOf(message.text, first);
  const near = nearLine(rules, answers);
  if (!near.length) return { verdict: null, cost };
  const { state, before } = await contextFor(ctx, server.guild, message);
  const second = questionsFor(near, true);
  const look = await ctx.decide({ state, questions: second });
  cost += costOf(state, second);
  return { verdict: outcome(near, look.answers, server, before), cost };
}

// ── The budget ──

const nextMidnight = (now = Date.now()) => (Math.floor(now / 86_400_000) + 1) * 86_400_000;
const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

export interface Spend { day: string; total: number; servers: Record<string, number> }
export const spendOf = (server: Server): Spend => {
  const spend = rowOf<Spend>(server.bot, "ai_spend", { day: "", total: 0, servers: {} });
  return spend.day === today() ? spend : { day: today(), total: 0, servers: {} };
};

/** Why the AI isn't asked about this message now, or null: paused, this server's cap, or saving and it isn't risky. */
export function aiHeld(server: Server, message: { user: string; text: string; replyTo: string }, now = Date.now()): "paused" | "saving" | null {
  if (rowOf<number>(server.bot, "ai_paused_until", 0) > now || rowOf<number>(server.rows, "ai_paused_until", 0) > now) return "paused";
  const spend = spendOf(server);
  if (spend.total < AI_SAVE_AT * AI_BUDGET_USD) return null;
  const risky = youngerThan(message.user, RISKY_ACCOUNT_MS, now) || hasLinkOrMention(message.text) || message.replyTo !== "";
  return risky ? null : "saving";
}

/** A call failed: camel's budget pauses the AI until midnight UTC; other failures, 5 in a row, rest it 5 minutes. */
export async function aiFailed(ctx: Ctx, core: ModCore, server: Server, error: unknown): Promise<"budget" | "trouble" | "failed"> {
  const said = errorText(error);
  core.log(`the AI check failed, so a message stays up: ${said}`);
  if (/AI budget/i.test(said)) {
    server.bot.set("ai_paused_until", nextMidnight());
    await saveRow(ctx, "", "ai_paused_until", nextMidnight());
    return "budget";
  }
  const failures = rowOf<number>(server.bot, "ai_failures", 0) + 1;
  server.bot.set("ai_failures", failures);
  await saveRow(ctx, "", "ai_failures", failures);
  if (failures < AI_TROUBLE.failures) return "failed";
  server.bot.set("ai_paused_until", Date.now() + AI_TROUBLE.pauseMs);
  await saveRow(ctx, "", "ai_paused_until", Date.now() + AI_TROUBLE.pauseMs);
  await saveRow(ctx, "", "ai_failures", 0);
  return "trouble";
}

/** A call answered: the failures in a row start over (a write only when there were some). */
export async function aiAnswered(ctx: Ctx, server: Server): Promise<void> {
  if (rowOf<number>(server.bot, "ai_failures", 0) === 0) return;
  server.bot.set("ai_failures", 0);
  await saveRow(ctx, "", "ai_failures", 0);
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
