import { describe, expect, it } from "vitest";
import { aiTodayLine, costInCredits, creditsLine, planLine } from "./credits";

const store = "https://discord.com/application-directory/1/store";

describe("the account menu's credits", () => {
  it("says what they hold, with thousands; nothing when it couldn't be read", () => {
    expect(creditsLine({ balance: 1240, plan: null, store, products: null })).toBe("Credits: 1,240");
    expect(creditsLine({ balance: 0, plan: null, store, products: null })).toBe("Credits: 0");
    expect(creditsLine({ balance: -300, plan: null, store, products: null })).toBe("You owe 300 credits from a refund. Your next purchase pays them first.");
    expect(creditsLine({ balance: null, plan: null, store, products: null })).toBeNull();
  });

  it("says their monthly plan: what's left, and when it renews or ends (UTC days)", () => {
    expect(planLine({ balance: 1240, plan: { tier: "plus", provider: "discord", left: 300, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null }, store, products: null })).toBe("Monthly plan: 300 left, renews Nov 28");
    expect(planLine({ balance: 1240, plan: { tier: "plus", provider: "discord", left: 1000, renewsAt: null, endsAt: "2026-11-28T23:30:00.000Z" }, store, products: null })).toBe("Monthly plan: 1,000 left, ends Nov 28");
    expect(planLine({ balance: 2200, plan: { tier: "pro", provider: "stripe", left: 2200, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null }, store, products: null })).toBe("camelBot Pro: 2,200 left, renews Nov 28");
    expect(planLine({ balance: 100, plan: { tier: "pro", provider: "stripe", left: 100, renewsAt: null, endsAt: null }, store, products: null })).toBe("camelBot Pro: 100 left");
    expect(planLine({ balance: 1240, plan: null, store, products: null })).toBeNull();
  });
});

describe("AI as credits, never money", () => {
  it("reads raw cost at what the same AI takes from a balance: $1 of free AI is 175 credits", () => {
    expect(aiTodayLine({ spentUsd: 0, dailyUsd: 1 })).toBe("AI today: 0 of 175 used");
    expect(aiTodayLine({ spentUsd: 0.42, dailyUsd: 50 })).toBe("AI today: 74 of 8,750 used");
  });
  it("past the free amount, says what the day has used", () => {
    expect(aiTodayLine({ spentUsd: 2, dailyUsd: 1 })).toBe("AI today: 350 credits");
  });
  it("shows the shared monthly spend and limit, including when all free AI is used", () => {
    expect(aiTodayLine({ spentUsd: 35 / 175, dailyUsd: 100 / 175 }, "en", "month")).toBe("Free AI this month: 35 of 100 used");
    expect(aiTodayLine({ spentUsd: 100 / 175, dailyUsd: 100 / 175 }, "en", "month")).toBe("Free AI this month: 100 of 100 used");
  });
  it("for an account without limits, says what the day or the month has used and no limit", () => {
    expect(aiTodayLine({ spentUsd: 1.08, dailyUsd: 1_000_000 }, "en-US", "day", true)).toBe("AI today: 189 credits");
    expect(aiTodayLine({ spentUsd: 1.08, dailyUsd: 1_000_000 }, "en-US", "month", true)).toBe("AI this month: 189 credits");
  });
  it("words a run's cost", () => {
    expect([0, 0.0031, 0.006, 0.02].map((usd) => costInCredits(usd))).toEqual(["0 credits", "under 1 credit", "1 credit", "4 credits"]);
  });
});
