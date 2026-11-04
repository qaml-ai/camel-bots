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
