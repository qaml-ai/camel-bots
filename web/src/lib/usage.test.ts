import { describe, expect, it } from "vitest";
import type { CreditLedger, CreditsToday } from "@/api/types";
import { mockCreditsToday, poolWalletMode } from "@/api/mock/usage";
import { creditsBar, lastSevenDays, lotParts, botsUsage, showUsageRing, showTimeWarning, mostUsedBots, poolUsage, todaysKinds, usageOf, usageState, whole } from "./usage";

const NOW = Date.parse("2026-11-04T18:00:00Z");
const row = (pool: string, left: number, paid = 0, free = 175) => ({ pool, freeCredits: free, leftCredits: left, usedCredits: free - left, paidCredits: paid });
const day = (patch: Partial<CreditsToday> = {}): CreditsToday => ({
  day: "2026-11-04", resetsAt: "2026-11-05T00:00:00.000Z", balance: 1590,
  pools: [row("builder", 52), row("bot:mochi", 0, 42), row("bot:dice", 96), row("bot:wagon", 160), row("bot:quote", 175)],
  botsPool: null, bots: [], botsForecast: null, pace: 30, forecast: { fraction: 1, lastsUntilReset: true, runsOutAt: null }, low: false, ...patch,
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

  it("free AI and the paid forecast keep separate amounts; builder never inherits a paid-only warning while free", () => {
    const builder = poolUsage(day(), "builder", NOW)!;
    expect(builder).toMatchObject({ state: "free", free: 52 / 175, used: 123, resetsIn: "6h", lasts: null, runsOutIn: null });
    const low = day({ balance: 120, forecast: { fraction: 0.38, lastsUntilReset: false, runsOutAt: "2026-11-04T20:18:00.000Z" }, low: true });
    expect(poolUsage(low, "bot:mochi", NOW)).toMatchObject({ state: "credits", fraction: 0.38, lasts: false, runsOutIn: "2h", used: 217 });
    expect(usageOf(row("x", 0), { balance: 10, forecast: null, resetsAt: "2026-11-04T18:42:00.000Z" }, NOW)).toMatchObject({ fraction: 1, lasts: null, resetsIn: "42m" });
  });

  it.each([undefined, "day", "month"] as const)("passes the %s period through both usage readings", period => {
    const today = day({ period, botsPool: { freeCredits: 100, usedCredits: 80, leftCredits: 20, heldCredits: 0 } });
    expect(poolUsage(today, "builder", NOW)?.period).toBe(period ?? "day");
    expect(botsUsage(today, NOW)?.period).toBe(period ?? "day");
  });

  it("a run-out before the reset warns in daily mode, and in monthly mode only within three days", () => {
    const runsOut = (days: number) => new Date(NOW + days * 86_400_000).toISOString();
    const credits = (period: "day" | "month" | undefined, days: number) => poolUsage(day({
      period, resetsAt: "2026-12-01T00:00:00.000Z", balance: 120, pools: [row("builder", 0, 30)],
      forecast: { fraction: 0.2, lastsUntilReset: false, runsOutAt: runsOut(days) },
    }), "builder", NOW);
    expect(showTimeWarning(credits(undefined, 5))).toBe(true);
    expect(showTimeWarning(credits("month", 5))).toBe(false);
    expect(credits("month", 5)).toMatchObject({ lasts: false, runsOutIn: "5d", soon: false });
    expect(showTimeWarning(credits("month", 3))).toBe(true);
    expect(showTimeWarning(credits("month", 2.5))).toBe(true);
  });

  it("whole credits in the locale's way, at least 1 when there's any", () => {
    expect([whole(96.25), whole(0.3), whole(0), whole(1590), whole(1590, "de"), whole(-40)]).toEqual(["96", "1", "0", "1,590", "1.590", "-40"]);
  });
});

describe("one shared bots pool", () => {
  const state = { bots: ["mochi", "quizzy", "welcomer", "pebble", "remindy"].map(id => ({ bot: { id, status: id === "remindy" ? "draft" : "live" } })) } as Parameters<typeof mockCreditsToday>[0];
  it("the five moments have one ring and a warning only when AI stops before free AI returns", () => {
    const expected = [["moment1", "free", false, false], ["moment2", "free", true, true], ["moment3", "credits", true, true], ["moment4", "out", true, false], ["no-credits", "free", true, true]] as const;
    for (const [moment, mode, ring, warning] of expected) {
      const usage = botsUsage(mockCreditsToday(state, `?mockUsage=${moment}`, undefined, NOW), NOW)!;
      expect([usage.state, showUsageRing(usage), showTimeWarning(usage)]).toEqual([mode, ring, warning]);
    }
  });
  it("only the pool supplies the free total; top bots use their own free plus paid spend", () => {
    const today = mockCreditsToday(state, "?mockUsage=moment3", undefined, NOW);
    expect(botsUsage(today, NOW)!.row.freeCredits).toBe(45);
    expect(mostUsedBots(today, state.bots.map(({bot}) => ({id: bot.id, name: bot.id}))).slice(0,2).map(row => row.used)).toEqual([91,16]);
    expect(showUsageRing(usageOf(row("builder", 15, 0, 60), today, NOW))).toBe(true);
    expect(showUsageRing(usageOf(row("builder", 15.01, 0, 60), today, NOW))).toBe(false);
  });
});

describe("the bars above camel-builder's box", () => {
  const none = { low: null, builder: null };
  it("credits low first, then camel-builder at 20% or less with credits held; daily mode closes both for the day", () => {
    expect(creditsBar(day({ low: true }), none, NOW)).toBe("credits_low");
    expect(creditsBar(day({ low: true, pools: [row("builder", 15)] }), none, NOW)).toBe("credits_low");
    expect(creditsBar(day({ low: true, pools: [row("builder", 15)] }), { low: "2026-11-04", builder: null }, NOW)).toBe("builder_low");
    expect(creditsBar(day({ pools: [row("builder", 35)] }), none, NOW)).toBe("builder_low");
    expect(creditsBar(day({ pools: [row("builder", 36)] }), none, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 0)] }), none, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 15)] }), { low: null, builder: "2026-11-04" }, NOW)).toBeNull();
    expect(creditsBar(day({ pools: [row("builder", 15)] }), { low: null, builder: "2026-11-03" }, NOW)).toBe("builder_low");
  });

  it.each(["day", "month"] as const)("keeps the builder dismissal for the %s and the credits dismissal for the day", period => {
    const today = day({ period, pools: [row("builder", 15)] });
    const yesterday = { low: "2026-11-03", builder: "2026-11-03" };
    expect(creditsBar(today, yesterday, NOW)).toBe(period === "month" ? null : "builder_low");
    expect(creditsBar(today, { ...yesterday, builder: "2026-10-31" }, NOW)).toBe("builder_low");
    expect(creditsBar({ ...today, low: true }, yesterday, NOW)).toBe("credits_low");
    expect(creditsBar({ ...today, low: true }, { low: today.day, builder: today.day }, NOW)).toBeNull();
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
  it("the five-bot scene enables the selected wallet, including zero credits", () => {
    expect(poolWalletMode("?mock=pool&mockUsage=moment2")).toBe("180");
    expect(poolWalletMode("?mock=pool&mockUsage=out")).toBe("0");
    expect(poolWalletMode("?mock=pool&mockUsage=no-credits")).toBe("0");
    expect(poolWalletMode("?mock=seeded")).toBeNull();
    expect(poolWalletMode("?mock=seeded&mockCredits=1240")).toBe("1240");
  });
  it("balance stays the account's when no scenario is selected", () => {
    const state = { bots: [] } as unknown as Parameters<typeof mockCreditsToday>[0];
    expect(mockCreditsToday(state, "", 14, NOW).balance).toBe(14);
    expect(mockCreditsToday(state, "?mockUsage=moment2", 14, NOW).balance).toBe(180);
  });
});
