/**
 * When a person's AI comes back once it is used up, and the words for it (docs/paid-credits.md). Free AI is daily,
 * back at midnight UTC, or monthly under MONTHLY_FREE_TIER, back at 00:00 UTC on the 1st. A paid plan's credits
 * replace the monthly free AI, so a plan holder's AI comes back with the plan's next month, or when they buy credits.
 * The daily words are the ones people read before the monthly free tier, unchanged.
 */
import type { Db, Sql } from "../db.ts";
import { HostError } from "../discord/manage.ts";
import type { EndUserCredits } from "./credits.ts";
import { activeOwnerTier } from "./creator-sql.ts";

/**
 * When AI comes back. `day`: the next midnight UTC. `month`: the 1st of the next UTC month (`at`). `plan`: a paid
 * plan's next month, at `at` when it is known (null: not at hand, or the plan ends instead). A failed tier read
 * keeps the monthly free words, with its reset unconfirmed.
 */
export type AiBack = { period: "day" } | { period: "month"; at: number; unconfirmed?: true } | { period: "plan"; at: number | null };

export const DAILY_BACK: AiBack = Object.freeze({ period: "day" });

/** When AI comes back by itself, in epoch milliseconds, if known. */
export function aiBackAt(back: AiBack, now = Date.now()): number | undefined {
  if (back.period === "month" && back.unconfirmed) return undefined;
  return back.period === "day" ? new Date(now).setUTCHours(24, 0, 0, 0) : back.at ?? undefined;
}

/** The 1st of the next UTC month, when the monthly free AI comes back. */
export function nextUtcMonthStart(now = Date.now()): number {
  const at = new Date(now);
  return Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1);
}

/** A day as people read it, in UTC: "December 1". */
export const utcDate = (ms: number) => new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(ms));

/** Hours until the next midnight UTC, as people read them for a daily budget. */
export function resetsIn(now = Date.now()): string {
  const midnight = new Date(now);
  midnight.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((midnight.getTime() - now) / 3_600_000);
  return hours <= 1 ? "in about an hour" : `in ${hours} hours`;
}

/**
 * When `owner`'s AI comes back. `monthly`: whether the monthly free tier covers them (EndUserCredits.isMonthlyCovered).
 * `plan`: their plan from a wallet already read (null: none); left out, their tier is read from our purchase records,
 * with no renewal date. A read that fails counts as Free.
 */
export async function aiBack(db: Db | Sql, owner: string, monthly: boolean, now = Date.now(), plan?: { renewsAt: string | null } | null): Promise<AiBack> {
  if (!monthly) return DAILY_BACK;
  if (plan !== undefined) return plan ? { period: "plan", at: plan.renewsAt ? Date.parse(plan.renewsAt) : null } : { period: "month", at: nextUtcMonthStart(now) };
  const tier = await activeOwnerTier(db, owner, new Date(now)).catch(() => null);
  if (tier === null) return { period: "month", at: nextUtcMonthStart(now), unconfirmed: true };
  return tier === "free" ? { period: "month", at: nextUtcMonthStart(now) } : { period: "plan", at: null };
}

/** The owner of a bot (or whoever pays for it) has no AI left: the bot's AI is refused (ctx.ai, agents, voice). */
export function botAiUsed(back: AiBack): string {
  if (back.period === "day") return "This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.";
  if (back.period === "month") return `This bot's owner has used this month's free AI for their bots. It comes back on ${utcDate(back.at)}, or as soon as they buy credits.`;
  return back.at
    ? `This bot's owner has used all their AI credits. It comes back on ${utcDate(back.at)}, or as soon as they buy credits.`
    : "This bot's owner has used all their AI credits. It comes back as soon as they have more.";
}

/** The refusal a live bot sees, with the same reset as its message. */
export function botAiRefusal(back: AiBack, now = Date.now()): HostError {
  return new HostError(botAiUsed(back), "day", aiBackAt(back, now));
}

/** Look up the payer's reset only once a live call or turn is refused. */
export async function botAiRefusalFor(db: Db | Sql, subject: string, credits?: EndUserCredits): Promise<HostError> {
  const now = Date.now();
  const back = await aiBack(db, subject, credits?.isMonthlyCovered?.(subject) === true, now);
  return botAiRefusal(back, now);
}

/** A preview's AI refused because the person building has no AI left. */
export function previewAiUsed(back: AiBack, now = Date.now()): string {
  if (back.period === "day") return `camel-builder's own daily limit (separate from your bots' AI budget), which pays for AI in previews, is used up. It resets ${resetsIn(now)}.`;
  if (back.period === "month") return `Your free AI for this month is used up, so AI in previews is paused. It comes back on ${utcDate(back.at)}, or as soon as you buy credits.`;
  return back.at !== null
    ? `You've used all your AI credits, so AI in previews is paused. It comes back on ${utcDate(back.at)}, or as soon as you buy credits.`
    : "You've used all your AI credits, so AI in previews is paused. It comes back as soon as you have more.";
}

/** The same, for a bot asked to listen in a voice call. */
export function listenUsed(back: AiBack): string {
  if (back.period === "day") return "This bot's owner has used today's AI budget for their bots and has no credits left. Listening comes back at midnight UTC, or as soon as they buy credits.";
  if (back.period === "month") return `This bot's owner has used this month's free AI for their bots and has no credits left. Listening comes back on ${utcDate(back.at)}, or as soon as they buy credits.`;
  return back.at
    ? `This bot's owner has used all their AI credits. Listening comes back on ${utcDate(back.at)}, or as soon as they buy credits.`
    : "This bot's owner has used all their AI credits. Listening comes back as soon as they have more.";
}

/** A voice preview refused because the person building has no AI left. */
export function voicePreviewsUsed(back: AiBack): string {
  if (back.period === "day") return "Your camel-builder budget for today is used up: previews come back tomorrow (midnight UTC)";
  if (back.period === "month") return `Your free AI for this month is used up. Voice previews come back on ${utcDate(back.at)}, or as soon as you buy credits.`;
  return back.at
    ? `You're out of credits. Voice previews come back on ${utcDate(back.at)}, when your plan renews, or as soon as you buy credits.`
    : "You're out of credits. Voice previews come back as soon as you have more.";
}
