import { describe, expect, it } from "vitest";
import type { CreditLedger, CreditsToday } from "@/api/types";
import { mockCreditsToday } from "@/api/mock/usage";
import { creditsBar, lastSevenDays, lotParts, menuPools, poolUsage, todaysKinds, usageOf, usageState, whole } from "./usage";

const NOW = Date.parse("2026-11-04T18:00:00Z");
const row = (pool: string, left: number, paid = 0, free = 175) => ({ pool, freeCredits: free, leftCredits: left, usedCredits: free - left, paidCredits: paid });
const day = (patch: Partial<CreditsToday> = {}): CreditsToday => ({
  day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: 1590,
  pools: [row("builder", 52), row("bot:mochi", 0, 42), row("bot:dice", 96), row("bot:wagon", 160), row("bot:quote", 175)],
  pace: 30, forecast: { fraction: 1, lastsUntilReset: true, runsOutAt: null }, low: false, ...patch,
});

describe("a pool's state", () => {
  it("free with free AI left; on your credits without it while credits are held; out without either", () => {
    expect(usageState({ leftCredits: 0.5 }, 0)).toBe("free");
    expect(usageState({ leftCredits: 0 }, 1)).toBe("credits");
    expect(usageState({ leftCredits: 0 }, 0)).toBe("out");
    expect(usageState({ leftCredits: -0.2 }, -40)).toBe("out");
  });

  it("missing data is never zero: no row, or an unread balance, has no state", () => {
    expect(usageState(undefined, 100)).toBeNull();
    expect(usageState({ leftCredits: 0 }, null)).toBeNull();
    expect(poolUsage(day(), "bot:gone", NOW)).toBeNull();
    expect(poolUsage(day({ balance: null, forecast: null }), "builder", NOW)).toBeNull();
    expect(poolUsage(undefined, "builder", NOW)).toBeNull();
  });

  it("the blue ring is left of free; the gold ring is the forecast's share, the same for every pool on credits", () => {
    const builder = poolUsage(day(), "builder", NOW)!;
    expect(builder).toMatchObject({ state: "free", free: 52 / 175, used: 123, resetsIn: "6h", lasts: true, runsOutIn: null });
    const low = day({ balance: 120, forecast: { fraction: 0.38, lastsUntilReset: false, runsOutAt: "2026-11-04T20:18:00.000Z" }, low: true });
    expect(poolUsage(low, "bot:mochi", NOW)).toMatchObject({ state: "credits", fraction: 0.38, lasts: false, runsOutIn: "2h", used: 217 });
    expect(usageOf(row("x", 0), { balance: 10, forecast: null, resetsAt: "2026-11-04T18:42:00.000Z" }, NOW)).toMatchObject({ fraction: 1, lasts: null, resetsIn: "42m" });
  });

  it("whole credits in the locale's way, at least 1 when there's any", () => {
    expect([whole(96.25), whole(0.3), whole(0), whole(1590), whole(1590, "de"), whole(-40)]).toEqual(["96", "1", "0", "1,590", "1.590", "-40"]);
  });
});

describe("the account menu's tiles", () => {
  const bots = [{ id: "quote", name: "Quote Keeper" }, { id: "dice", name: "Dice Goblins" }, { id: "mochi", name: "Mochi" }, { id: "wagon", name: "Welcome Wagon" }];

  it("camel-builder, then the two bots that used the most today (credits included); the rest counted", () => {
    const tiles = menuPools(day(), bots);
    expect(tiles.builder?.leftCredits).toBe(52);
    expect(tiles.bots.map(entry => entry.bot.name)).toEqual(["Mochi", "Dice Goblins"]);
    expect([tiles.rest, tiles.restFree]).toEqual([2, true]);
  });

  it("ties go by name; bots without a row are left out; the rest aren't all free when one is out", () => {
    const today = day({ pools: [row("builder", 175), row("bot:quote", 100), row("bot:dice", 100), row("bot:mochi", 0), row("bot:wagon", 120)], balance: 0 });
    const tiles = menuPools(today, [...bots, { id: "unknown", name: "Aardvark" }]);
    expect(tiles.bots.map(entry => entry.bot.name)).toEqual(["Mochi", "Dice Goblins"]);
    expect([tiles.rest, tiles.restFree]).toEqual([2, true]);
    const busy = menuPools(day({ pools: [row("builder", 175), row("bot:a", 0), row("bot:b", 10), row("bot:c", 0)] }), [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }]);
    expect(busy.bots.map(entry => entry.bot.id)).toEqual(["a", "c"]);
    expect([busy.rest, busy.restFree]).toEqual([1, true]);
    expect(menuPools(day({ pools: [row("bot:a", 0), row("bot:b", 10), row("bot:c", 0), row("bot:d", 0)] }), [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }, { id: "d", name: "D" }])).toMatchObject({ builder: null, rest: 2, restFree: false });
  });
});

describe("the bars above camel-builder's box", () => {
  const none = { low: null, builder: null };
  it("credits low first, then camel-builder at 20% or less with credits held; each closes for the day", () => {
    expect(creditsBar(day({ low: true }), none, NOW)).toBe("credits_low");
    expect(creditsBar(day({ low: true, pools: [row("builder", 15)] }), none, NOW)).toBe("credits_low");
    expect(creditsBar(day({ low: true, pools: [row("builder", 15)] }), { low: "2026-11-04", builder: null }, NOW)).toBe("builder_low");
    expect(creditsBar(day({ pools: [row("builder", 35)] }), none, NOW)).toBe("builder_low");
    expect(creditsBar(day({ pools: [row("builder", 36)] }), none, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 0)] }), none, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 15)] }), { low: null, builder: "2026-11-04" }, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 15)] }), { low: null, builder: "2026-11-03" }, NOW)).toBe("builder_low");
  });

  it("never without credits held (the free AI bars have that), unread, or from another day", () => {
    expect(creditsBar(day({ balance: 0, low: false, pools: [row("builder", 15)] }), none, NOW)).toBeNull();
    expect(creditsBar(day({ balance: null, low: false }), none, NOW)).toBeNull();
    expect(creditsBar(day({ day: "2026-11-03", low: true }), none, NOW)).toBeNull();
    expect(creditsBar(undefined, none, NOW)).toBeNull();
  });
});

describe("Credits and usage", () => {
  const ledger = {
    today: { day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", pools: [] },
    spend: { range: "day" as const, from: "2026-11-03T18:00:00.000Z", to: "2026-11-04T18:00:00.000Z", truncated: false, rows: [
      { at: "2026-11-03T23:00:00.000Z", pool: "bot:mochi", resource: "voice" as const, credits: 50 },
      { at: "2026-11-04T09:00:00.000Z", pool: "bot:mochi", resource: "voice" as const, credits: 100 },
      { at: "2026-11-04T10:00:00.000Z", pool: "bot:mochi", resource: "voice" as const, credits: 60 },
      { at: "2026-11-04T10:00:00.000Z", pool: "bot:mochi", resource: "ai" as const, credits: 45 },
      { at: "2026-11-04T10:00:00.000Z", pool: "builder", resource: "builder" as const, credits: 9 },
    ] },
    days: [
      { day: "2026-11-04", pool: "bot:mochi", freeCredits: 175, paidCredits: 42 },
      { day: "2026-10-29", pool: "bot:mochi", freeCredits: 175, paidCredits: 10 },
      { day: "2026-10-28", pool: "bot:mochi", freeCredits: 175, paidCredits: 99 },
      { day: "2026-11-02", pool: "builder", freeCredits: 80, paidCredits: 0 },
      { day: "2026-11-01", pool: "bot:quiet", freeCredits: 0, paidCredits: 0 },
    ],
  } satisfies Pick<CreditLedger, "today" | "spend" | "days">;

  it("today's kinds for a pool: only since midnight UTC, most first", () => {
    expect(todaysKinds(ledger, "bot:mochi")).toEqual([{ resource: "voice", credits: 160 }, { resource: "ai", credits: 45 }]);
    expect(todaysKinds({ ...ledger, spend: null }, "bot:mochi")).toEqual([]);
  });

  it("the last 7 UTC days per pool, today included, most first, empty ones hidden", () => {
    expect(lastSevenDays(ledger, NOW)).toEqual([{ pool: "bot:mochi", free: 350, paid: 52, total: 402 }, { pool: "builder", free: 80, paid: 0, total: 80 }]);
  });

  it("the balance by lot: camelBot Plus, other credits that end, then bought and earned", () => {
    expect(lotParts([{ credits: 650, expiresAt: null, plan: false }, { credits: 940, expiresAt: "2026-12-01T00:00:00.000Z", plan: true }])).toEqual([
      { kind: "plan", credits: 940, endsAt: "2026-12-01T00:00:00.000Z" }, { kind: "kept", credits: 650, endsAt: null },
    ]);
    expect(lotParts([{ credits: 30, expiresAt: "2027-01-01T00:00:00.000Z", plan: false }, { credits: 0, expiresAt: null, plan: false }])).toEqual([{ kind: "expiring", credits: 30, endsAt: "2027-01-01T00:00:00.000Z", endingCredits: 30 }]);
  });

  it("free credits ending soonest sum only the lots at that time, regardless of order or the plan", () => {
    const soon = "2026-12-01T00:00:00.000Z", later = "2026-12-10T00:00:00.000Z";
    expect(lotParts([
      { credits: 100, expiresAt: later, plan: false },
      { credits: 40, expiresAt: soon, plan: false },
      { credits: 940, expiresAt: soon, plan: true },
      { credits: 10, expiresAt: soon, plan: false },
      { credits: 500, expiresAt: null, plan: false },
    ])).toEqual([
      { kind: "plan", credits: 940, endsAt: soon },
      { kind: "expiring", credits: 150, endsAt: soon, endingCredits: 50 },
      { kind: "kept", credits: 500, endsAt: null },
    ]);
  });
});

describe("the mock's day", () => {
  it("busy, low and out read as the design's", () => {
    const state = { bots: [{ bot: { id: "mochi" } }, { bot: { id: "dice" } }, { bot: { id: "wagon" } }] } as unknown as Parameters<typeof mockCreditsToday>[0];
    const busy = mockCreditsToday(state, "?mockUsage=busy", 0, NOW);
    expect([busy.balance, busy.low, poolUsage(busy, "bot:mochi", NOW)?.state, poolUsage(busy, "builder", NOW)?.resetsIn]).toEqual([1590, false, "credits", "6h"]);
    const low = mockCreditsToday(state, "?mockUsage=low", undefined, NOW);
    expect(low.low).toBe(true);
    expect(low.forecast!.fraction).toBeCloseTo(0.385, 2);
    expect(poolUsage(low, "bot:mochi", NOW)?.runsOutIn).toBe("2h");
    const out = mockCreditsToday(state, "?mockUsage=out", undefined, NOW);
    expect(["builder", "bot:mochi", "bot:dice"].map(pool => poolUsage(out, pool, NOW)?.state)).toEqual(["out", "out", "free"]);
    expect(poolUsage(out, "builder", NOW)?.resetsIn).toBe("42m");
    // Without a scenario asked for, /api/me's mock balance.
    expect(mockCreditsToday(state, "", 240, NOW).balance).toBe(240);
  });
});
