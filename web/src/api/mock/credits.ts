import type { CreditLedger, CreditRange, CreditResource } from "../types";
import type { MockState } from "./db";

/**
 * The mock Credits page (GET /api/credits): the mock person's bots, a pack and a plan month with its expiring credits,
 * and a believable day or week of spend. ?mockLedger=empty: a new account with nothing spent or bought.
 */
export function mockCredits(state: MockState, search: string, options: { range?: CreditRange; before?: number } = {}): CreditLedger {
  const range = options.range ?? "day";
  const now = Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  const resetsAt = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
  const bots = state.bots.slice(0, 4).map(entry => ({ id: `bot:${entry.bot.id}`, kind: "bot" as const, name: entry.bot.name, deleted: false }));
  const pools = [{ id: "builder", kind: "builder" as const, name: "camel-builder", deleted: false }, ...bots];
  if (new URLSearchParams(search).get("mockLedger") === "empty") {
    return { balance: 0, lots: [], expiring: null, pools, today: { day, resetsAt, pools: pools.map(pool => ({ pool: pool.id, freeCredits: 175, usedCredits: 0, leftCredits: 175, paidCredits: 0, decide: pool.kind === "bot" ? { freeCredits: 43.75, usedCredits: 0, leftCredits: 43.75 } : null })) }, spend: { range, from: new Date(now - 86_400_000).toISOString(), to: new Date(now).toISOString(), truncated: false, rows: [] }, days: [], history: { rows: [], next: null } };
  }
  const planEnds = new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1)).toISOString();
  const used = [8.75 * 9, 175, 61.2, 12.4];
  const today = pools.map((pool, index) => {
    const usedCredits = Math.min(175, used[index] ?? 0);
    return { pool: pool.id, freeCredits: 175, usedCredits, leftCredits: Math.round((175 - usedCredits) * 100) / 100, paidCredits: index === 1 ? 42 : 0,
      decide: pool.kind === "bot" ? { freeCredits: 43.75, usedCredits: index === 1 ? 6.5 : 0, leftCredits: index === 1 ? 37.25 : 43.75 } : null };
  });
  // Spend: per hour over the day, or per day over the week, per pool and resource.
  const step = range === "day" ? 3_600_000 : 86_400_000;
  const to = Math.ceil(now / step) * step, count = range === "day" ? 24 : 7;
  const shapes: Array<[string, CreditResource, number]> = [["builder", "builder", 6], [bots[0]?.id ?? "", "voice", 18], [bots[0]?.id ?? "", "agent", 7], [bots[0]?.id ?? "", "decide", 0.6], [bots[1]?.id ?? "", "ai", 3], [bots[1]?.id ?? "", "images", 4.5], [bots[2]?.id ?? "", "agent", 1.2]];
  const rows = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(to - (count - i) * step).toISOString();
    for (const [pool, resource, base] of shapes) {
      if (!pool) continue;
      // Quiet nights, busy evenings: a shape that reads as real use.
      const hour = new Date(at).getUTCHours();
      const wave = range === "day" ? Math.max(0, Math.sin(((hour - 6) / 24) * Math.PI * 2)) : 0.6 + ((i * 7 + base) % 5) / 10;
      const credits = Math.round(base * wave * (range === "day" ? 1 : 14) * 100) / 100;
      if (credits > 0) rows.push({ at, pool, resource, credits });
    }
  }
  const days = Array.from({ length: 14 }, (_, i) => new Date(now - i * 86_400_000).toISOString().slice(0, 10)).flatMap((date, i) => [
    { day: date, pool: "builder", freeCredits: Math.round((40 + ((i * 37) % 120)) * 100) / 100, paidCredits: i % 4 === 0 ? 12 : 0 },
    ...(bots[0] ? [{ day: date, pool: bots[0].id, freeCredits: 175, paidCredits: Math.round((20 + ((i * 53) % 90)) * 100) / 100 }] : []),
    ...(bots[1] ? [{ day: date, pool: bots[1].id, freeCredits: Math.round((30 + ((i * 29) % 100)) * 100) / 100, paidCredits: 0 }] : []),
  ]);
  const at = (daysAgo: number, hour = 15) => new Date(Date.parse(`${new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10)}T${String(hour).padStart(2, "0")}:12:00Z`)).toISOString();
  const history = [
    { id: "9", at: at(0, 9), kind: "spend" as const, credits: -100, label: `No "Made with camelAI" on ${bots[1]?.name ?? "a bot"} for 30 days` },
    { id: "w2", at: at(1, 23), kind: "writeoff" as const, credits: 3.2, label: "AI past your credits, not charged" },
    { id: "8", at: at(2), kind: "reward" as const, credits: 50, label: "Earned credits: server" },
    { id: "7", at: at(4), kind: "plan" as const, credits: 1250, label: `camelBot Plus: 1250 credits for the month from ${at(4).slice(0, 10)}` },
    { id: "6", at: at(4, 14), kind: "expiry" as const, credits: -212, label: "Plan credits expired" },
    { id: "5", at: at(9), kind: "purchase" as const, credits: 1050, label: "1050 credits bought in Discord" },
    { id: "4", at: at(12), kind: "referral" as const, credits: 100, label: "Referral reward: Mia signed up" },
    { id: "3", at: at(13), kind: "refund" as const, credits: -500, label: "Refunded in Discord: pack500" },
    { id: "2", at: at(14), kind: "purchase" as const, credits: 500, label: "500 credits bought in Discord" },
  ].filter(row => !options.before || Number(row.id) < options.before);
  return {
    balance: 1588, lots: [{ credits: 940, expiresAt: planEnds, plan: true }, { credits: 648, expiresAt: null, plan: false }], expiring: { credits: 940, at: planEnds },
    pools, today: { day, resetsAt, pools: today }, spend: { range, from: new Date(to - count * step).toISOString(), to: new Date(to).toISOString(), truncated: false, rows },
    days, history: { rows: history, next: null },
  };
}
