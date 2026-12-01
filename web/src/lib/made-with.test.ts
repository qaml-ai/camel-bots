import { describe, expect, it } from "vitest";
import type { MadeWith } from "@/api/types";
import { madeWithNote, madeWithShown, withoutStoreAddress } from "./made-with";

const store = "https://discord.com/application-directory/1000000000000000001/store";
const line = (madeWith: Omit<MadeWith, "storeUrl">) => madeWithNote({ ...madeWith, storeUrl: store }, "UTC");

describe("the Made with camelAI switch's line", () => {
  it("says what turning it off costs, and that the plan makes it free on up to 5 bots", () => {
    expect(line({ shown: true, why: "shown", until: null, price: 100 })).toBe("Turning it off costs 100 credits every 30 days for this bot. It's free on up to 5 bots with camelBot Plus.");
  });
  it("with the plan: one of the bots it covers, and how many are used", () => {
    expect(line({ shown: false, why: "plan", until: null, plan: { used: 2, of: 5 }, price: 0 })).toBe("Included in camelBot Plus (2 of 5 bots).");
    expect(line({ shown: false, why: "plan", until: null, price: 0 })).toBe("Included in camelBot Plus (up to 5 bots).");
  });
  it("with the plan and room: free, and how many are used", () => {
    expect(line({ shown: true, why: "shown", until: null, plan: { used: 1, of: 5 }, price: 0 })).toBe("Turning it off is free with camelBot Plus. You've used 1 of 5 bots.");
  });
  it("with camelBot Pro: covers all bots without a cap", () => {
    expect(line({ shown: false, why: "plan", until: null, plan: { used: 5, of: null }, price: 0 })).toBe("Included in camelBot Pro on all bots.");
    expect(line({ shown: true, why: "shown", until: null, plan: { used: 5, of: null }, price: 0 })).toBe("Turning it off is free on all bots with camelBot Pro.");
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", plan: { used: 5, of: null }, price: 0 })).toBe("Off until Nov 28. Then camelBot Pro covers it.");
  });
  it("with the plan and no room: what this one costs", () => {
    expect(line({ shown: true, why: "shown", until: null, plan: { used: 5, of: 5 }, price: 100 })).toBe("camelBot Plus covers 5 bots, and all 5 are in use. This one costs 100 credits every 30 days.");
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", plan: { used: 5, of: 5 }, price: 0 })).toBe("Off until Nov 28. Renews from your credits.");
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", plan: { used: 4, of: 5 }, price: 0 })).toBe("Off until Nov 28. Then camelBot Plus covers it.");
  });
  it("a payment still going through: try again in a few minutes (the server's price is 100 until then)", () => {
    expect(line({ shown: true, why: "paying", until: null, plan: { used: 0, of: 5 }, price: 100 })).toBe("A payment for this bot is still going through. Try again in a few minutes.");
  });
  it("paid: off until the day the 30 days end, renewed from credits", () => {
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", price: 0 })).toBe("Off until Nov 28. Renews from your credits.");
  });
  it("short: back on, and why", () => {
    expect(line({ shown: true, why: "short", until: null, price: 100 })).toBe("It's back on. There weren't enough credits to renew it.");
    expect(line({ shown: true, why: "short", until: null, plan: { used: 0, of: 5 }, price: 0 })).toBe("Turning it off is free with camelBot Plus. You've used 0 of 5 bots.");
  });
  it("back on with paid days left: off again is free until they end", () => {
    expect(line({ shown: true, why: "shown", until: "2026-11-28T21:35:20.918Z", price: 0 })).toBe("Turning it off is free until Nov 28, then 100 credits every 30 days.");
    expect(line({ shown: true, why: "shown", until: "2026-11-28T21:35:20.918Z", plan: { used: 5, of: 5 }, price: 0 })).toBe("Turning it off is free until Nov 28, then 100 credits every 30 days.");
  });
});

describe("madeWithShown", () => {
  it("is the line's state, and on without paid credits", () => {
    expect(madeWithShown({})).toBe(true);
    expect(madeWithShown({ madeWith: { shown: false, why: "paid", until: "2026-11-28T00:00:00.000Z", price: 0, storeUrl: store } })).toBe(false);
    expect(madeWithShown({ madeWith: { shown: true, why: "short", until: null, price: 100, storeUrl: store } })).toBe(true);
  });
});

describe("withoutStoreAddress", () => {
  it("ends the server's words with a period where the store's address was", () => {
    expect(withoutStoreAddress(`Turning off “Made with camelAI” costs 100 credits for 30 days, and you have 40. Get more credits, or camelBot Plus, in our store: ${store}`))
      .toBe("Turning off “Made with camelAI” costs 100 credits for 30 days, and you have 40. Get more credits, or camelBot Plus, in our store.");
    expect(withoutStoreAddress("Something else went wrong.")).toBe("Something else went wrong.");
  });
});
