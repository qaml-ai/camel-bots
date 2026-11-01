import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CREDIT_OFFERS, PAYWALL_TRIGGERS } from "@shared/paywall";
import type { MeCredits } from "@/api/types";

vi.mock("@/api", () => ({ api: { paywallEvent: vi.fn().mockResolvedValue(undefined) } }));
import { api } from "@/api";
import { backIn, messagesLeft, paywallOffers, usageBarText, usageLevel } from "./paywall";

const NOW = Date.parse("2026-10-30T19:00:00Z");
const today = "2026-10-30";
const credits: NonNullable<MeCredits> = { balance: 0, plan: null, store: "store", products: null };
const input = { credits, budget: { dailyUsd: 1, spentUsd: 0, previewsUsd: 0 }, outOn: null, lowClosedOn: null };

describe("usageLevel", () => {
  it("has no bar while credits are off, unread, or held, even after a refusal", () => {
    for (const held of [null, { ...credits, balance: null }, { ...credits, balance: 1 }]) {
      expect(usageLevel({ ...input, credits: held, outOn: today }, NOW)).toBeNull();
    }
  });
  it("uses 80% for low and 99% for out; an empty or missing budget says nothing", () => {
    for (const [spentUsd, level] of [[0, null], [0.79, null], [0.8, "low"], [0.85, "low"], [0.98, "low"], [0.99, "out"], [1, "out"], [1.2, "out"]] as const) {
      expect(usageLevel({ ...input, budget: { ...input.budget, spentUsd } }, NOW)).toBe(level);
    }
    expect(usageLevel({ ...input, budget: undefined }, NOW)).toBeNull();
    expect(usageLevel({ ...input, budget: { ...input.budget, dailyUsd: 0, spentUsd: 1 } }, NOW)).toBeNull();
  });
  it("remembers refusals and low dismissals for only their UTC day; out cannot be dismissed", () => {
    const low = { ...input, budget: { ...input.budget, spentUsd: 0.85 }, lowClosedOn: today };
    expect(usageLevel(low, NOW)).toBeNull();
    expect(usageLevel(low, NOW + 86_400_000)).toBe("low");
    expect(usageLevel({ ...low, budget: undefined, outOn: today }, NOW)).toBe("out");
    expect(usageLevel({ ...input, outOn: today }, NOW + 86_400_000)).toBeNull();
    expect(usageLevel({ ...low, budget: { ...input.budget, spentUsd: 1 } }, NOW)).toBe("out");
    expect(usageLevel({ ...input, credits: { ...credits, balance: -5 }, outOn: today }, NOW)).toBe("out");
  });
});

describe("backIn", () => {
  it("counts down to UTC midnight in the server's words", () => {
    expect(backIn(NOW)).toBe("in 5 hours");
    expect(backIn(Date.parse("2026-10-30T22:30:00Z"))).toBe("in 2 hours");
    expect(backIn(Date.parse("2026-10-30T23:30:00Z"))).toBe("in about an hour");
    expect(backIn(Date.parse("2026-10-31T00:00:00Z"))).toBe("in 24 hours");
  });
});

describe("paywallOffers", () => {
  for (const trigger of PAYWALL_TRIGGERS) {
    it(`offers the biggest pack and Plus for ${trigger}, Plus and the small pack for made_with`, () => {
      const offers = paywallOffers(trigger, false);
      expect(offers.cards.map(offer => offer.product)).toEqual(trigger === "made_with" ? ["plan", "pack500"] : ["pack2500", "plan"]);
      expect(offers.more.map(offer => offer.product)).toEqual(trigger === "made_with" ? ["pack1000", "pack2500"] : ["pack500", "pack1000"]);
      for (const offer of [...offers.cards, ...offers.more]) expect(offer.price).toBe(`$${CREDIT_OFFERS[offer.product].priceUsd.toFixed(2)}`);
    });
    it(`offers only packs to a person with Plus, from ${trigger}`, () => {
      const offers = paywallOffers(trigger, true);
      expect(offers.cards.map(offer => offer.product)).toEqual(["pack2500", "pack1000"]);
      expect(offers.more.map(offer => offer.product)).toEqual(["pack500"]);
    });
  }

  it("says what a bigger pack gives past the same money in small packs, and keeps Plus the best value", () => {
    const { cards, more } = paywallOffers("menu", false);
    const badges = Object.fromEntries([...cards, ...more].map(offer => [offer.product, offer.badge]));
    expect(badges).toEqual({ pack500: undefined, pack1000: "50 bonus credits", pack2500: "150 bonus credits", plan: "Best value" });
    const rate = (product: keyof typeof CREDIT_OFFERS) => CREDIT_OFFERS[product].credits / CREDIT_OFFERS[product].priceUsd;
    for (const product of ["pack500", "pack1000", "pack2500"] as const) expect(rate("plan")).toBeGreaterThan(rate(product));
  });

  // A person worked this out when the $24.99 pack gave no more than five $4.99 packs.
  it("never lets smaller packs beat a bigger one for the same money", () => {
    const { pack500: small, pack1000: middle, pack2500: big } = CREDIT_OFFERS;
    expect(Math.floor(middle.priceUsd / small.priceUsd) * small.credits).toBeLessThan(middle.credits);
    for (let middles = 0; middles * middle.priceUsd <= big.priceUsd; middles++) {
      const smalls = Math.floor((big.priceUsd - middles * middle.priceUsd) / small.priceUsd);
      expect(middles * middle.credits + smalls * small.credits).toBeLessThan(big.credits);
    }
  });
});

describe("automatic opening", () => {
  let storage: Map<string, string>;
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    storage = new Map();
    vi.stubGlobal("window", { localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  });
  afterEach(() => vi.unstubAllGlobals());
  it("opens once a UTC day and again on the next, including after a reload", async () => {
    const wall = await import("./paywall");
    expect(wall.outOfFreeAi(NOW)).toBe(true);
    wall.closePaywall();
    expect(wall.outOfFreeAi(NOW + 1000)).toBe(false);
    expect(storage.get("camel.paywall.auto")).toBe(today);
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "shown", trigger: "out" });
    vi.resetModules();
    const reloaded = await import("./paywall");
    expect(reloaded.outOfFreeAi(NOW + 2000)).toBe(false);
    expect(reloaded.outOfFreeAi(NOW + 86_400_000)).toBe(true);
  });
  it("does not replace an open dialog; a click can always open it", async () => {
    const wall = await import("./paywall");
    wall.openPaywall("gift");
    expect(wall.outOfFreeAi(NOW)).toBe(false);
    wall.closePaywall();
    expect(wall.outOfFreeAi(NOW)).toBe(true);
    wall.closePaywall();
    wall.openPaywall("out");
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "shown", trigger: "gift" });
  });
  it("keeps the day's state on the page when storage throws, and ignores event failures", async () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => { throw Error("blocked"); }, setItem: () => { throw Error("blocked"); } } });
    vi.mocked(api.paywallEvent).mockRejectedValueOnce(Error("offline"));
    const wall = await import("./paywall");
    expect(wall.outOfFreeAi(NOW)).toBe(true);
    wall.closePaywall();
    expect(wall.outOfFreeAi(NOW)).toBe(false);
    expect(() => wall.closeLowBar(NOW)).not.toThrow();
    expect(wall.outOfFreeAi(NOW + 86_400_000)).toBe(true);
  });
});

describe("the bar's words", () => {
  it("counts the messages left, at least one", () => {
    expect(messagesLeft({ dailyUsd: 1, spentUsd: 0.8 })).toBe(4);
    expect(messagesLeft({ dailyUsd: 1, spentUsd: 0.85 })).toBe(3);
    expect(messagesLeft({ dailyUsd: 1, spentUsd: 0.99 })).toBe(1);
  });
  it("says them, one message or many, and when it comes back", () => {
    const at = Date.parse("2026-10-30T20:30:00Z");
    expect(usageBarText("low", 3, at)).toBe("About 3 messages of today's free AI left. It comes back in 4 hours.");
    expect(usageBarText("low", 1, at)).toBe("About 1 message of today's free AI left. It comes back in 4 hours.");
    expect(usageBarText("out", 1, at)).toBe("You're out of free AI for today. It comes back in 4 hours.");
  });
});
