export interface CreditsForecast { fraction: number; lastsUntilReset: boolean; runsOutAt: string | null }

/** How far the shared credits go at the recent paid pace, until free AI resets. */
export function creditsForecast(balance: number | null, pace: number | null, resetsAt: number, now: number): CreditsForecast | null {
  if (balance === null) return null;
  if (balance <= 0) return { fraction: 0, lastsUntilReset: false, runsOutAt: new Date(now).toISOString() };
  if (pace === null) return null;
  const need = pace * ((resetsAt - now) / 3_600_000);
  if (pace <= 0 || need <= 0) return { fraction: 1, lastsUntilReset: true, runsOutAt: null };
  const lastsUntilReset = balance >= need;
  return {
    fraction: Math.max(0, Math.min(1, balance / need)), lastsUntilReset,
    runsOutAt: lastsUntilReset ? null : new Date(now + balance / pace * 3_600_000).toISOString(),
  };
}

export interface BotsForecast { poolRunsOutAt: string | null; repliesStopAt: string | null; lastsUntilReset: boolean }

/** Recent bot pace spends free AI first. Other paid work can spend the wallet during that free runway. */
export function botsForecast(left: number, balance: number, botPace: number, otherPaidPace: number, resetsAt: number, now: number): BotsForecast {
  const free = creditsForecast(left, botPace, resetsAt, now)!;
  if (free.lastsUntilReset) return { poolRunsOutAt: null, repliesStopAt: null, lastsUntilReset: true };
  const poolRunsOutAt = free.runsOutAt!;
  const at = Date.parse(poolRunsOutAt);
  const remaining = Math.max(0, balance - Math.max(0, otherPaidPace) * (at - now) / 3_600_000);
  const paid = creditsForecast(remaining, Math.max(0, botPace) + Math.max(0, otherPaidPace), resetsAt, at)!;
  return { poolRunsOutAt, repliesStopAt: paid.runsOutAt, lastsUntilReset: paid.lastsUntilReset };
}
