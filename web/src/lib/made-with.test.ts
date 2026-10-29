import { describe, expect, it } from "vitest";
import type { MadeWith } from "@/api/types";
import { madeWithNote, madeWithPrice, madeWithShown, withoutStoreAddress } from "./made-with";

const store = "https://discord.com/application-directory/1000000000000000001/store";
const line = (madeWith: Omit<MadeWith, "storeUrl">) => madeWithNote({ ...madeWith, storeUrl: store }, "UTC");

describe("the Made with camelAI switch's line", () => {
  it("says what turning it off costs, and that the plan makes it free on up to 3 bots", () => {
    expect(line({ shown: true, why: "shown", until: null })).toBe("Turning it off costs 100 credits every 30 days for this bot. It's free on up to 3 bots with camelBot Plus.");
  });
  it("with the plan: one of the bots it covers, and how many are used", () => {
    expect(line({ shown: false, why: "plan", until: null, plan: { used: 2, of: 3 } })).toBe("Included in camelBot Plus (2 of 3 bots).");
  });
  it("with the plan and room: free, and how many are used", () => {
    expect(line({ shown: true, why: "shown", until: null, plan: { used: 1, of: 3 } })).toBe("Turning it off is free with camelBot Plus. You've used 1 of 3 bots.");
  });
  it("with the plan and no room: what this one costs", () => {
    expect(line({ shown: true, why: "shown", until: null, plan: { used: 3, of: 3 } })).toBe("camelBot Plus covers 3 bots, and all 3 are in use. This one costs 100 credits every 30 days.");
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", plan: { used: 3, of: 3 } })).toBe("Off until Nov 28. Renews from your credits.");
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z", plan: { used: 2, of: 3 } })).toBe("Off until Nov 28. Then camelBot Plus covers it.");
  });
  it("paid: off until the day the 30 days end, renewed from credits", () => {
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z" })).toBe("Off until Nov 28. Renews from your credits.");
  });
  it("short: back on, and why", () => {
    expect(line({ shown: true, why: "short", until: null })).toBe("It's back on. There weren't enough credits to renew it.");
  });
  it("back on with paid days left: off again is free until they end", () => {
    expect(line({ shown: true, why: "shown", until: "2026-11-28T21:35:20.918Z" })).toBe("Turning it off is free until Nov 28, then 100 credits every 30 days.");
  });
});

describe("madeWithPrice: what turning it off costs, as the note says (sent as expect)", () => {
  const price = (madeWith: Omit<MadeWith, "storeUrl">) => madeWithPrice({ ...madeWith, storeUrl: store });
  it("free with a free place in camelBot Plus, or paid days left; else 100", () => {
    expect(price({ shown: true, why: "shown", until: null })).toBe(100);
    expect(price({ shown: true, why: "shown", until: null, plan: { used: 2, of: 3 } })).toBe(0);
    expect(price({ shown: true, why: "shown", until: null, plan: { used: 3, of: 3 } })).toBe(100);
    expect(price({ shown: true, why: "shown", until: "2026-11-28T21:35:20.918Z", plan: { used: 3, of: 3 } })).toBe(0);
    expect(price({ shown: true, why: "short", until: null, plan: null })).toBe(100);
    expect(price({ shown: true, why: "short", until: null, plan: { used: 0, of: 3 } })).toBe(0);
  });
});

describe("madeWithShown", () => {
  it("is the line's state, and on without paid credits", () => {
    expect(madeWithShown({})).toBe(true);
    expect(madeWithShown({ madeWith: { shown: false, why: "paid", until: "2026-11-28T00:00:00.000Z", storeUrl: store } })).toBe(false);
    expect(madeWithShown({ madeWith: { shown: true, why: "short", until: null, storeUrl: store } })).toBe(true);
  });
});

describe("withoutStoreAddress", () => {
  it("ends the server's words with a period where the store's address was", () => {
    expect(withoutStoreAddress(`Turning off “Made with camelAI” costs 100 credits for 30 days, and you have 40. Get more credits, or camelBot Plus, in our store: ${store}`))
      .toBe("Turning off “Made with camelAI” costs 100 credits for 30 days, and you have 40. Get more credits, or camelBot Plus, in our store.");
    expect(withoutStoreAddress("Something else went wrong.")).toBe("Something else went wrong.");
  });
});
