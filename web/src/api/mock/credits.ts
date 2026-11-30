import { FREE_TIER } from "@shared/free-tier";
import type { CreditLedger, CreditRange, CreditResource } from "../types";
import type { MockState } from "./db";
import { mockCreditsToday, monthScenario } from "./usage";

/**
 * The mock Credits page (GET /api/credits): the mock person's bots, a plan month and bought credits, and today's free AI
 * and spend from the same day as /api/credits/today (mock/usage.ts, `?mockUsage`), so the page, the rail and the menu
 * agree. ?mockLedger=empty: a new account with nothing spent or bought. `balance`: /api/me's mock one.
 */
export function mockCredits(state: MockState, search: string, options: { range?: CreditRange; before?: number } = {}, balance?: number | null): CreditLedger {
  const range = options.range ?? "day";
  const now = Date.now();
  const usage = mockCreditsToday(state, search, balance, now);
  const day = usage.day;
  const bots = state.bots.map(entry => ({ id: `bot:${entry.bot.id}`, kind: "bot" as const, name: entry.bot.name, deleted: false }));
  const pools = [{ id: "builder", kind: "builder" as const, name: "camel-builder", deleted: false }, ...bots];
  const decide = (pool: string, index: number) => (pool === "builder" ? null : index === 1 ? { freeCredits: 43.75, usedCredits: 6.5, leftCredits: 37.25 } : { freeCredits: 43.75, usedCredits: 0, leftCredits: 43.75 });
  if (new URLSearchParams(search).get("mockLedger") === "empty") {
    return { balance: 0, lots: [], expiring: null, pools, today: { day, resetsAt: usage.resetsAt, pools: pools.map(pool => ({ pool: pool.id, freeCredits: pool.kind === "builder" ? FREE_TIER.firstDaysCredits : FREE_TIER.botCredits, usedCredits: 0, leftCredits: pool.kind === "builder" ? FREE_TIER.firstDaysCredits : FREE_TIER.botCredits, paidCredits: 0, decide: pool.kind === "bot" ? { freeCredits: 43.75, usedCredits: 0, leftCredits: 43.75 } : null })) }, spend: { range, from: new Date(now - 86_400_000).toISOString(), to: new Date(now).toISOString(), truncated: false, rows: [] }, days: [], history: { rows: [], next: null } };
  }
  const month = monthScenario(search);
  const planEnds = usage.plan?.renewsAt ?? new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1)).toISOString();
  const held = usage.balance ?? 0;
  // Monthly: a plan's credits are all plan credits; a free account's are bought ones.
  const plan = month ? (usage.plan ? held : 0) : Math.min(940, Math.max(0, held));
  const lots = [{ credits: plan, expiresAt: planEnds, plan: true }, { credits: Math.max(0, held - plan), expiresAt: null, plan: false }].filter(lot => lot.credits > 0);
  const today = usage.pools.map((row, index) => ({ ...row, decide: decide(row.pool, index) }));

  // What each pool used today, by resource: Mochi's day is mostly voice calls.
  const splits: Array<Array<[CreditResource, number]>> = [[["builder", 1]], [["voice", 160], ["ai", 45], ["images", 12]], [["ai", 50], ["images", 29]], [["agent", 1]], [["ai", 1]]];
  const parts = (index: number, total: number): Array<[CreditResource, number]> => {
    const split = splits[index] ?? [["agent", 1]];
    const sum = split.reduce((all, [, weight]) => all + weight, 0);
    return split.map(([resource, weight]) => [resource, Math.round((total * weight) / sum * 100) / 100]);
  };
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const rows: NonNullable<CreditLedger["spend"]>["rows"] = [];
  // The last 7 days per pool (today's from today's numbers), as Last 7 days shows them.
  const week = [857, 1050, 561, 105, 30];
  const weekPaid = [0, 268, 0, 0, 0];
  const days: CreditLedger["days"] = [];
  today.forEach((row, index) => {
    const used = row.usedCredits + row.paidCredits;
    if (range === "day") for (const [resource, credits] of parts(index, used)) if (credits > 0) rows.push({ at: new Date(hour).toISOString(), pool: row.pool, resource, credits });
    days.push({ day, pool: row.pool, freeCredits: row.usedCredits, paidCredits: row.paidCredits });
    for (let back = 1; back <= 13; back++) {
      const date = new Date(Date.parse(`${day}T00:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
      const free = back <= 6 ? (week[index] ?? 0) / 6 : 40 + ((back * 37 + index * 11) % 100);
      const paid = back <= 6 ? (weekPaid[index] ?? 0) / 6 : 0;
      if (free > 0 || paid > 0) days.push({ day: date, pool: row.pool, freeCredits: Math.round(free * 100) / 100, paidCredits: Math.round(paid * 100) / 100 });
      if (range === "week" && back < 7) for (const [resource, credits] of parts(index, free + paid)) if (credits > 0) rows.push({ at: `${date}T00:00:00.000Z`, pool: row.pool, resource, credits });
    }
  });
  const step = range === "day" ? 3_600_000 : 86_400_000;
  const to = Math.ceil(now / step) * step, count = range === "day" ? 24 : 7;

  const at = (daysAgo: number, hourOfDay = 15) => new Date(Date.parse(`${new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10)}T${String(hourOfDay).padStart(2, "0")}:12:00Z`)).toISOString();
  const history = [
    { id: "9", at: at(0, 9), kind: "spend" as const, credits: -100, label: `No "Made with camelAI" on ${bots[1]?.name ?? "a bot"} for 30 days` },
    { id: "w2", at: at(1, 23), kind: "writeoff" as const, credits: 3.2, label: null },
    { id: "8", at: at(2), kind: "reward" as const, credits: 50, label: "Earned credits: server" },
    { id: "7", at: at(4), kind: "plan" as const, credits: 1000, label: `camelBot Plus: 1000 credits for the month from ${at(4).slice(0, 10)}` },
    { id: "6", at: at(4, 14), kind: "expiry" as const, credits: -212, label: null },
    { id: "5", at: at(9), kind: "purchase" as const, credits: 1050, label: "1050 credits bought in Discord" },
    { id: "4", at: at(12), kind: "referral" as const, credits: 100, label: "Referral reward: Mia signed up" },
    { id: "3", at: at(13), kind: "refund" as const, credits: -500, label: "Refunded in Discord: pack500" },
    { id: "2", at: at(14), kind: "purchase" as const, credits: 500, label: "500 credits bought in Discord" },
  ].filter(row => !options.before || Number(row.id) < options.before);
  return {
    balance: usage.balance, lots, expiring: plan > 0 ? { credits: plan, at: planEnds } : null,
    pools, today: { day, resetsAt: usage.resetsAt, ...(usage.period ? { period: usage.period } : {}), ...(usage.plan ? { plan: usage.plan } : {}), pools: today }, spend: { range, from: new Date(to - count * step).toISOString(), to: new Date(to).toISOString(), truncated: false, rows },
    days, history: { rows: history, next: null },
  };
}
