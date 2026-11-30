export interface CreditsForecast { fraction: number; lastsUntilReset: boolean; runsOutAt: string | null }

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monthly mode: paid spend over the last 7 days (never before the month began), averaged over at least 24 hours. */
const PACE_DAYS = 7;
const PACE_FLOOR_HOURS = 24;
/** Monthly mode: credits are "low" only when they run out before the reset and within this many days. */
export const LOW_WITHIN_DAYS = 3;

/** Measure spend within the current allowance period. Average a new month's spend over at least a day. */
export function paceWindow(now: number, monthly: boolean, periodStart: number): { from: number; hours: number; step: "day" | "hour" } {
  const start = monthly ? now - PACE_DAYS * DAY : Math.floor((now - 2 * HOUR) / HOUR) * HOUR;
  const from = Math.max(start, periodStart);
  return { from, hours: Math.max((now - from) / HOUR, monthly ? PACE_FLOOR_HOURS : 1 / 6), step: monthly ? "day" : "hour" };
}

/** Whether to warn (the credits_low bar and DM): daily, any run-out before midnight; monthly, within LOW_WITHIN_DAYS too. */
export function lowSoon(balance: number | null, forecast: CreditsForecast | null, now: number, monthly: boolean): boolean {
  return balance !== null && balance > 0 && forecast !== null && !forecast.lastsUntilReset
    && (!monthly || (forecast.runsOutAt !== null && Date.parse(forecast.runsOutAt) - now <= LOW_WITHIN_DAYS * DAY));
}

/** How far the shared credits go at the recent paid pace, until free AI resets. */
export function creditsForecast(balance: number | null, pace: number | null, resetsAt: number, now: number): CreditsForecast | null {
  if (balance === null) return null;
  if (balance <= 0) return { fraction: 0, lastsUntilReset: false, runsOutAt: new Date(now).toISOString() };
  if (pace === null) return null;
  const need = pace * ((resetsAt - now) / HOUR);
  if (pace <= 0 || need <= 0) return { fraction: 1, lastsUntilReset: true, runsOutAt: null };
  const lastsUntilReset = balance >= need;
  return {
    fraction: Math.max(0, Math.min(1, balance / need)), lastsUntilReset,
    runsOutAt: lastsUntilReset ? null : new Date(now + balance / pace * HOUR).toISOString(),
  };
}

export interface BotsForecast { poolRunsOutAt: string | null; repliesStopAt: string | null; lastsUntilReset: boolean }

/** Work using the pool spends free AI first. Other paid work can spend the wallet in the meantime. */
export function botsForecast(left: number, balance: number, poolPace: number, otherPaidPace: number, resetsAt: number, now: number): BotsForecast {
  const free = creditsForecast(left, poolPace, resetsAt, now)!;
  if (free.lastsUntilReset) return { poolRunsOutAt: null, repliesStopAt: null, lastsUntilReset: true };
  const poolRunsOutAt = free.runsOutAt!;
  const at = Date.parse(poolRunsOutAt);
  const remaining = Math.max(0, balance - Math.max(0, otherPaidPace) * (at - now) / HOUR);
  const paid = creditsForecast(remaining, Math.max(0, poolPace) + Math.max(0, otherPaidPace), resetsAt, at)!;
  return { poolRunsOutAt, repliesStopAt: paid.runsOutAt, lastsUntilReset: paid.lastsUntilReset };
}
