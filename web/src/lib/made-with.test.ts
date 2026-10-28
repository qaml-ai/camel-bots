import { describe, expect, it } from "vitest";
import type { MadeWith } from "@/api/types";
import { madeWithNote, madeWithShown, withoutStoreAddress } from "./made-with";

const store = "https://discord.com/application-directory/1000000000000000001/store";
const line = (madeWith: Omit<MadeWith, "storeUrl">) => madeWithNote({ ...madeWith, storeUrl: store }, "UTC");

describe("the Made with camelAI switch's line", () => {
  it("says what turning it off costs, and that the plan makes it free", () => {
    expect(line({ shown: true, why: "shown", until: null })).toBe("Turning it off costs 100 credits every 30 days for this bot. It's free with camelBot Plus.");
  });
  it("with the plan: off on every bot", () => {
    expect(line({ shown: false, why: "plan", until: null })).toBe("Off on all your bots with camelBot Plus.");
  });
  it("paid: off until the day the 30 days end, renewed from credits", () => {
    expect(line({ shown: false, why: "paid", until: "2026-11-28T21:35:20.918Z" })).toBe("Off until Nov 28. Renews from your credits.");
  });
  it("short: back on, and why", () => {
    expect(line({ shown: true, why: "short", until: null })).toBe("It's back on: not enough credits to renew.");
  });
  it("back on with paid days left: off again is free until they end", () => {
    expect(line({ shown: true, why: "shown", until: "2026-11-28T21:35:20.918Z" })).toBe("Turning it off is free until Nov 28, then 100 credits every 30 days.");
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
