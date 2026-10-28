import { describe, expect, it, vi } from "vitest";
import { buyCreditsAction, creditsLine, planLine } from "./credits";

const store = "https://discord.com/application-directory/1/store";

describe("the account menu's credits", () => {
  it("says what they hold, with thousands; nothing when it couldn't be read", () => {
    expect(creditsLine({ balance: 1240, plan: null, store })).toBe("Credits: 1,240");
    expect(creditsLine({ balance: 0, plan: null, store })).toBe("Credits: 0");
    expect(creditsLine({ balance: -300, plan: null, store })).toBe("You owe 300 credits from a refund. Your next purchase pays them first.");
    expect(creditsLine({ balance: null, plan: null, store })).toBeNull();
  });

  it("says their monthly plan: what's left, and when it renews or ends (UTC days)", () => {
    expect(planLine({ balance: 1240, plan: { left: 300, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null }, store })).toBe("Monthly plan: 300 left, renews Nov 28");
    expect(planLine({ balance: 1240, plan: { left: 1250, renewsAt: null, endsAt: "2026-11-28T23:30:00.000Z" }, store })).toBe("Monthly plan: 1,250 left, ends Nov 28");
    expect(planLine({ balance: 1240, plan: null, store })).toBeNull();
  });
});

describe("Buy credits on a message turned away", () => {
  it("only for camel-builder's free AI used up, while paid credits are on: it opens the store in a new tab", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });
    try {
      const action = buyCreditsAction({ code: "free_ai_used", message: "camel-builder's free AI for today is used up." }, { balance: 0, plan: null, store });
      expect(action?.action.label).toBe("Buy credits");
      action?.action.onClick();
      expect(open).toHaveBeenCalledWith(store, "_blank", "noopener");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("none for the day's cap, the rate, other errors, or with paid credits off", () => {
    const credits = { balance: 0, plan: null, store };
    expect(buyCreditsAction({ code: "credit_day_limit", message: "x" }, credits)).toBeUndefined();
    expect(buyCreditsAction({ code: "builder_limit", message: "x" }, credits)).toBeUndefined();
    expect(buyCreditsAction(new Error("x"), credits)).toBeUndefined();
    expect(buyCreditsAction({ code: "free_ai_used", message: "x" }, null)).toBeUndefined();
  });
});
