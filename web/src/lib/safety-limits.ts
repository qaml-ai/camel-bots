import { SAFETY_DEFAULTS, SAFETY_KINDS, safetyLimitsRaised, type SafetyLimits } from "@shared/safety-limits";
import type { Bot } from "@/api/types";

/** Its limits now: its owner's, else the defaults. */
export function currentLimits(bot: Pick<Bot, "safetyLimits">): SafetyLimits {
  const own = bot.safetyLimits;
  if (!own) return structuredClone(SAFETY_DEFAULTS) as SafetyLimits;
  return { moderationPerMinute: own.moderationPerMinute, queue: own.queue, breaker: { ...own.breaker } };
}

/** Whether two sets of limits are the same (nothing to save). */
export const sameLimits = (a: SafetyLimits, b: SafetyLimits) =>
  a.moderationPerMinute === b.moderationPerMinute && a.queue === b.queue && SAFETY_KINDS.every((kind) => a.breaker[kind] === b.breaker[kind]);

/**
 * Whether saving `next` over `now` needs the warning first: it raises something (a higher limit, or queue turned on).
 * Lowering limits, or going back to the defaults, makes the bot safer and saves at once.
 */
export function raises(now: SafetyLimits, next: SafetyLimits): boolean {
  if (!safetyLimitsRaised(next)) return false;
  return next.moderationPerMinute > now.moderationPerMinute || (next.queue && !now.queue) || SAFETY_KINDS.some((kind) => next.breaker[kind] > now.breaker[kind]);
}
