// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { I18nProvider } from "@/i18n";
import es from "@/i18n/es.json";
import { renderWithClient } from "@/test/render";
import { CREDIT_OFFERS, PAYWALL_TRIGGERS } from "@shared/paywall";
import { tierLimitCounts } from "@shared/tier-limit-words";
import { ApiError, type MeCredits, type TierLimitInfo } from "@/api/types";

vi.mock("@/api", () => ({ api: { paywallEvent: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));
vi.mock("@/api/builder-chat", () => ({ builderChat: vi.fn() }));
import { api } from "@/api";
import {
  backIn,
  checkoutUrl,
  isHardPaywallTrigger,
  messagesLeft,
  paywallOffers,
  paywallWords,
  PLAN_COMPARISON_ROWS,
  recommendedTierFor,
  setCheckoutHandler,
  startCheckout,
  usageBarText,
  usageLevel,
} from "./paywall";

const NOW = Date.parse("2026-10-30T19:00:00Z");
const today = "2026-10-30";
const credits: NonNullable<MeCredits> = {
  balance: 0,
  plan: null,
  store: "https://discord.com/application-directory/1/store",
  products: {
    pack500: "https://discord.com/application-directory/1/store/500",
    pack1000: "https://discord.com/application-directory/1/store/1000",
    pack2500: "https://discord.com/application-directory/1/store/2500",
    plan: "https://discord.com/application-directory/1/store/plan",
  },
};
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
  it("remembers refusals and daily low dismissals for their UTC day; out cannot be dismissed", () => {
    const low = { ...input, budget: { ...input.budget, spentUsd: 0.85 }, lowClosedOn: today };
    expect(usageLevel(low, NOW)).toBeNull();
    expect(usageLevel(low, NOW + 86_400_000)).toBe("low");
    expect(usageLevel({ ...low, budget: undefined, outOn: today }, NOW)).toBe("out");
    expect(usageLevel({ ...input, outOn: today }, NOW + 86_400_000)).toBeNull();
    expect(usageLevel({ ...low, budget: { ...input.budget, spentUsd: 1 } }, NOW)).toBe("out");
    expect(usageLevel({ ...input, credits: { ...credits, balance: -5 }, outOn: today }, NOW)).toBe("out");
  });
  it("keeps a monthly low dismissal through the last UTC day of the month", () => {
    const low = { ...input, credits: { ...credits, freePeriod: "month" as const }, budget: { ...input.budget, spentUsd: 0.85 } };
    expect(usageLevel(low, NOW)).toBe("low");
    expect(usageLevel({ ...low, lowClosedOn: today }, Date.parse("2026-10-31T23:59:59Z"))).toBeNull();
    expect(usageLevel({ ...low, lowClosedOn: today }, Date.parse("2026-11-01T00:00:00Z"))).toBe("low");
  });
});

describe("backIn", () => {
  it("counts down to UTC midnight in daily mode and to the 1st of next UTC month in monthly mode", () => {
    expect(backIn(NOW)).toBe("in 5 hours");
    expect(backIn(Date.parse("2026-10-30T22:30:00Z"))).toBe("in 2 hours");
    expect(backIn(Date.parse("2026-10-30T23:30:00Z"))).toBe("in about an hour");
    expect(backIn(Date.parse("2026-10-31T00:00:00Z"))).toBe("in 24 hours");
    expect(backIn(Date.parse("2026-11-13T00:00:00Z"), "month")).toBe("in 18 days");
    expect(backIn(Date.parse("2026-11-29T12:00:00Z"), "month")).toBe("in 2 days");
    expect(backIn(Date.parse("2026-11-30T19:00:00Z"), "month")).toBe("in 5 hours");
    expect(paywallWords("out", null, Date.parse("2026-11-13T00:00:00Z"), "month").title).toBe("You're out of free AI for this month");
    expect(paywallWords("out", null, Date.parse("2026-11-13T00:00:00Z"), "month").line).toContain("in 18 days");
    expect(usageBarText("out", 1, Date.parse("2026-11-13T00:00:00Z"), "month")).toBe("You're out of free AI for this month. It comes back in 18 days.");
  });
});

describe("paywallOffers and tier pricing", () => {
  for (const trigger of PAYWALL_TRIGGERS) {
    it(`offers Plus ($9.99) and Pro ($19.99) side-by-side plus all three top-up packs for ${trigger}`, () => {
      const offers = paywallOffers(trigger, "free");
      expect(offers.plans.map(plan => plan.product)).toEqual(["plan", "pro"]);
      expect(offers.packs.map(pack => pack.product)).toEqual(["pack500", "pack1000", "pack2500"]);
      for (const offer of [...offers.plans, ...offers.packs]) {
        expect(offer.price).toBe(`$${CREDIT_OFFERS[offer.product].priceUsd.toFixed(2)}`);
      }
      expect(offers.recommendedTier).toBe(trigger === "public_link_limit" ? "pro" : "plus");
    });
  }

  it("recommends Pro to Plus users, hides Top-up credits on tier-limit paywalls, and defaults Pro users to Top-up on usage triggers", () => {
    const plusOffers = paywallOffers("bot_limit", "plus");
    expect(plusOffers.recommendedTier).toBe("pro");
    expect(plusOffers.plans.find(p => p.tier === "pro")?.button).toBe("Upgrade to Pro");
    expect(plusOffers.defaultTab).toBe("plans");
    expect(plusOffers.showPacksTab).toBe(false);

    const proOut = paywallOffers("out", "pro");
    expect(proOut.recommendedTier).toBeNull();
    expect(proOut.defaultTab).toBe("packs");
    expect(proOut.showPacksTab).toBe(true);
  });

  it("keeps each plan card crisp (3 highlights) with friendly Discord-native copy and zero technical jargon", () => {
    for (const trigger of PAYWALL_TRIGGERS) {
      const { plans, packs } = paywallOffers(trigger, "free");
      for (const plan of plans) expect(plan.points.length).toBeLessThanOrEqual(3);
      const allCopy = [...plans, ...packs].flatMap(offer => [offer.name, offer.button, ...offer.points]).join(" ");
      expect(allCopy).not.toMatch(/durable object|sqlite|shard|entitlement|\bbyob\b/i);
    }
    const { plans, packs } = paywallOffers("menu", "free");
    expect(plans[0]!.points).toEqual([
      "1,000 AI credits a month (about 100 camel-builder messages)",
      "Up to 5 bots · 5 custom Discord bots",
      "High bot capacity · No branding on 5 bots",
    ]);
    expect(plans[1]!.points).toEqual([
      "2,200 AI credits a month (about 220 camel-builder messages)",
      "Up to 15 bots · 15 custom Discord bots",
      "Scale bot capacity · No branding on any bot",
    ]);
    expect(paywallOffers("byob_limit", "free").plans.map(p => p.points[0])).toEqual(["Up to 5 custom Discord bots", "Up to 15 custom Discord bots"]);
    expect(paywallOffers("public_link_limit", "free").plans.map(p => p.points.slice(0, 2))).toEqual([
      ["Up to 5 live bots", "Up to 5 custom Discord bots"],
      ["Public install links included", "Up to 15 live bots"],
    ]);
    expect(paywallWords("menu").line).toBe("Upgrade for more bots, more custom Discord bots, and monthly AI credits. Or buy a top-up pack anytime.");
    expect(paywallWords("byob_limit").line).toBe("Give your bot its own Discord account, profile, and /commands instead of running through camelBot. Upgrade to Plus for up to 5 custom Discord bots, or Pro for up to 15.");
    const rows = PLAN_COMPARISON_ROWS("month");
    expect(rows.slice(0, 3)).toEqual([
      { label: "Live bots", free: "1", plus: "Up to 5", pro: "Up to 15" },
      { label: "Custom Discord bot", free: "1", plus: "Up to 5", pro: "Up to 15" },
      { label: "Servers per bot", free: "Unlimited", plus: "Unlimited", pro: "Unlimited" },
    ]);
    expect(rows.slice(-2)).toEqual([
      { label: "Bot storage", free: "Standard", plus: "4×", pro: "16×" },
      { label: "Bot traffic", free: "Standard", plus: "5×", pro: "20×" },
    ]);
    expect(packs.map(p => p.messages)).toEqual([50, 105, 265]);
  });

  it("says a plan's bot capacity as storage and traffic against Free's, from the tiers", () => {
    expect(paywallWords("capacity_limit").line).toBe("Your bot is handling a lot of data and traffic. Plus gives it 4× the storage and 5× the traffic of Free, and Pro gives it 16× and 20×.");
  });

  it("marks hard paywalls separately from gift and referrals", () => {
    expect(isHardPaywallTrigger("gift")).toBe(false);
    expect(isHardPaywallTrigger("referrals")).toBe(false);
    for (const trigger of PAYWALL_TRIGGERS.filter(t => t !== "gift" && t !== "referrals")) {
      expect(isHardPaywallTrigger(trigger)).toBe(true);
      const words = paywallWords(trigger, null, NOW);
      expect(words.title.length).toBeGreaterThan(0);
      expect(words.line.length).toBeGreaterThan(0);
    }
  });

  it("never lets smaller packs beat a bigger one for the same money", () => {
    const { pack500: small, pack1000: middle, pack2500: big } = CREDIT_OFFERS;
    expect(Math.floor(middle.priceUsd / small.priceUsd) * small.credits).toBeLessThan(middle.credits);
    for (let middles = 0; middles * middle.priceUsd <= big.priceUsd; middles++) {
      const smalls = Math.floor((big.priceUsd - middles * middle.priceUsd) / small.priceUsd);
      expect(middles * middle.credits + smalls * small.credits).toBeLessThan(big.credits);
    }
  });
});

describe("tier-limit refusals", () => {
  const old = { resource: "bot", tier: "free", requiredTier: null, limit: 1, current: 17, message: "Server's limit message." } satisfies TierLimitInfo;
  const bots = tierLimitCounts("bot", "free", 17, 1)!;

  it("builds the line from counts and falls back to the server's words for older or unrecognized details", () => {
    expect(paywallWords("bot_limit", { ...bots, message: old.message }).line).toBe(
      "You have 17 live bots, over your Free plan limit of 1. Existing bots stay online. Pause 17 bots to make room, or upgrade to camelBot Pro and pause 3.",
    );
    expect(paywallWords("bot_limit", old).line).toBe(old.message);
    expect(paywallWords("capacity_limit", { ...bots, resource: "capacity", message: old.message }).line).toBe(old.message);
  });

  it("suggests the plan that raises the limit even when further removals are needed", () => {
    expect(recommendedTierFor("bot_limit", "free", bots)).toBe("pro");
    expect(recommendedTierFor("bot_limit", "free", { ...bots, editor: true })).toBeNull();
    expect(recommendedTierFor("page_limit", "plus", tierLimitCounts("page", "plus", 12, 1))).toBeNull();
    expect(recommendedTierFor("page_limit", "free", tierLimitCounts("page", "free", 15, 1))).toBe("plus");
    expect(recommendedTierFor("bot_limit", "pro", bots)).toBeNull();
  });

  it("uses requiredTier on older refusals and the trigger when there is no refusal", () => {
    expect(recommendedTierFor("bot_limit", "free", old)).toBeNull();
    expect(recommendedTierFor("bot_limit", "free", { ...old, requiredTier: "plus" })).toBe("plus");
    expect(recommendedTierFor("bot_limit", "free")).toBe("plus");
  });

  it("keeps finite counts and explicit null upgrades and discards malformed fields", () => {
    const parse = (extra: unknown) => new ApiError(402, "tier_limit", old.message, undefined, undefined, undefined, extra).tierLimit;
    expect(parse(bots)).toStrictEqual({ ...bots, message: old.message });
    const noUpgrade = tierLimitCounts("page", "plus", 12, 1)!;
    expect(parse(noUpgrade)).toStrictEqual({ ...noUpgrade, message: old.message });
    expect(parse(old)).toStrictEqual(old);
    expect(parse({ ...old, editor: true })).toStrictEqual({ ...old, editor: true });
    for (const editor of [false, "true", 1]) expect(parse({ ...old, editor })).toStrictEqual(old);
    expect(parse({ ...old, adding: Infinity, needed: "12", upgradeTier: "free", upgradeNeeded: NaN })).toStrictEqual(old);
  });
});

describe("checkout abstraction", () => {
  afterEach(() => {
    setCheckoutHandler(null);
    vi.clearAllMocks();
  });

  it("delegates startCheckout to a registered custom handler (e.g. Stripe) and records the buy event", async () => {
    const custom = vi.fn();
    setCheckoutHandler(custom);
    await startCheckout("pro", "public_link_limit", credits);
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "buy", trigger: "public_link_limit", product: "pro" });
    expect(custom).toHaveBeenCalledWith({ product: "pro", trigger: "public_link_limit", credits });
  });

  it("falls back to the main Discord store when an optional pro SKU link is unset", () => {
    expect(checkoutUrl(credits, "plan")).toBe("https://discord.com/application-directory/1/store/plan");
    expect(checkoutUrl(credits, "pro")).toBe("https://discord.com/application-directory/1/store");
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
  it.each(["nested", "flat"])("opens on the matching trigger and keeps the counts from a %s 402 tier_limit", async shape => {
    await import("./paywall");
    const { realApi } = await import("@/api/real");
    const detail = { ...tierLimitCounts("bot", "free", 17, 1)!, editor: true, message: "Bot limit hit." };
    const body = shape === "nested" ? { error: { code: "tier_limit", ...detail } } : { error: "tier_limit", ...detail };
    vi.stubGlobal("fetch", async () => Response.json(body, { status: 402 }));
    await expect(realApi.updateBot("my-bot", { paused: false })).rejects.toMatchObject({ code: "tier_limit", tierLimit: detail });
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "shown", trigger: "bot_limit", placement: "refusal" });
  });
  it("says where it opened on shown and on a buy while it's open, and nothing after it closes", async () => {
    const wall = await import("./paywall");
    const limit = tierLimitCounts("byob", "free", 1)!;
    wall.openPaywall("byob_limit", null, limit, "create_flow");
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "shown", trigger: "byob_limit", placement: "create_flow" });
    await wall.startCheckout("plan", "byob_limit", credits);
    expect(api.paywallEvent).toHaveBeenCalledWith({ action: "buy", trigger: "byob_limit", product: "plan", placement: "create_flow" });
    wall.closePaywall();
    wall.tellPaywall("buy", "byob_limit", "plan");
    expect(api.paywallEvent).toHaveBeenLastCalledWith({ action: "buy", trigger: "byob_limit", product: "plan" });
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
  it("counts the messages left at 10 credits per message, at least one", () => {
    // 0.25 USD remaining * 175 cr/USD = 43.75 cr -> 4.375 -> 4; 0.2 USD -> 34.99999999999999 cr (IEEE 754) -> 3; 0.15 USD -> 26.25 cr -> 3
    expect(messagesLeft({ dailyUsd: 1, spentUsd: 0.75 })).toBe(4);
    expect(messagesLeft({ dailyUsd: 1, spentUsd: 0.8 })).toBe(3);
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


it("reads the headline, comparison and offers after the active catalog loads", async () => {
  const words = () => {
    const { plans, packs } = paywallOffers("menu", "free");
    const credits = PLAN_COMPARISON_ROWS("day")[3]!;
    return [paywallWords("menu").title, credits.label, credits.free, plans[0]!.button, packs[0]!.points[2]];
  };
  const english = ["Plans & credits", "Monthly AI credits", "Daily free", "Get Plus", "They never expire"];
  expect(words()).toEqual(english);
  window.history.replaceState(null, "", "?lang=es");
  const view = renderWithClient(createElement(I18nProvider, { children: createElement("span", null, "ready") }));
  await vi.waitFor(() => expect(view.textContent).toBe("ready"));
  const catalog: Record<string, string> = es;
  expect(words()).toEqual(english.map(key => catalog[key]));
});
