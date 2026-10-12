import { describe, expect, it } from "vitest";
import type { BotBudget } from "@/api/types";
import { budgetLine, budgetSteps, budgetStopped, resetsIn, usdText } from "./budget";

const NOW = Date.parse("2026-10-12T19:00:00.000Z");
const budget = (patch: Partial<BotBudget> = {}): BotBudget => ({
  dailyUsd: 1, isDefault: true, usedUsd: 0.42, leftUsd: 0.58, defaultUsd: 1, maxUsd: 5, owner: { usedUsd: 0.42, maxUsd: 20 },
  resetsAt: "2026-10-13T00:00:00.000Z", stopped: null, usesAi: true, ...patch,
});

describe("budget words", () => {
  it("writes dollars as people read them", () => {
    expect(usdText(1)).toBe("$1");
    expect(usdText(2.5)).toBe("$2.50");
    expect(usdText(0.4249)).toBe("$0.42");
    expect(usdText(0)).toBe("$0");
    expect(usdText(0.0004)).toBe("<$0.01");
  });
  it("says how long until it resets", () => {
    expect(resetsIn("2026-10-13T00:00:00.000Z", NOW)).toBe("5 h");
    expect(resetsIn("2026-10-13T00:00:00.000Z", Date.parse("2026-10-12T23:20:00.000Z"))).toBe("40 min");
  });
  it("offers steps above the budget up to the cap, the cap always one", () => {
    expect(budgetSteps(1, 5)).toEqual([2, 3, 5]);
    expect(budgetSteps(2, 5)).toEqual([3, 5]);
    expect(budgetSteps(1, 4)).toEqual([2, 3, 4]);
    expect(budgetSteps(1, 12.5)).toEqual([2, 3, 5, 10, 12.5]);
    expect(budgetSteps(5, 5)).toEqual([]);
  });
  it("says its use today, and what stopped it", () => {
    expect(budgetLine(budget(), NOW)).toBe("AI use today: $0.42 of $1 (resets in 5 h)");
    expect(budgetStopped(budget(), "mochi", NOW)).toBeNull();
    expect(budgetStopped(budget({ stopped: "bot", usedUsd: 1, leftUsd: 0 }), "mochi", NOW)).toBe("mochi's AI replies are failing: it used today's $1 AI budget. Raise its budget to keep it going today.");
    expect(budgetStopped(budget({ stopped: "bot", dailyUsd: 5, usedUsd: 5, leftUsd: 0 }), "mochi", NOW)).toMatch(/That's the most a bot can have; it resets in 5 h\.$/);
    expect(budgetStopped(budget({ stopped: "owner", owner: { usedUsd: 20, maxUsd: 20 } }), "mochi", NOW)).toBe("mochi's AI replies are failing: your bots together used today's $20 AI limit. It resets in 5 h.");
  });
});
