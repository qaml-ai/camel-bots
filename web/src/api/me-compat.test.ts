import { describe, expect, it } from "vitest";
import { TIER_LIMITS } from "@shared/tiers";
import { meSchema as productionMeSchema } from "./fixtures/me-8654006";
import { meSchema } from "./types";

// /api/me across the release that adds `emailSource`: production's page (8654006) and this one, each against
// production's node and this one. This node's answers are as tests/me-compat.test.ts gets them from a real node (an
// address or null in `email`, where it came from in `emailSource`); production's node sends the address alone.

const person = { id: "300000000000000031", name: "Ana", avatarUrl: null, notifyOffline: true, ops: false };
const THIS_NODE = {
  added: { ...person, email: "ana.added@example.com", emailSource: "added" },
  discord: { ...person, email: "ana@example.com", emailSource: "discord" },
  none: { ...person, email: null, emailSource: null },
};
const PRODUCTION_NODE = {
  discord: { ...person, email: "ana@example.com" },
  none: { ...person, email: null },
  // As e2e/production/startup.spec.ts answers: no email at all.
  bare: { id: "300000000000000031", name: "Ana", avatarUrl: null },
};

describe("this node, production's page", () => {
  it("drops termsAgreed and termsChanged, as it does emailSource", () => {
    expect(productionMeSchema.parse({ ...THIS_NODE.discord, termsAgreed: false, termsChanged: true })).toEqual({ ...person, email: "ana@example.com" });
  });

  it("reads every answer: the address as before, emailSource dropped", () => {
    expect(productionMeSchema.parse(THIS_NODE.added)).toEqual({ ...person, email: "ana.added@example.com" });
    expect(productionMeSchema.parse(THIS_NODE.discord)).toEqual({ ...person, email: "ana@example.com" });
    expect(productionMeSchema.parse(THIS_NODE.none)).toEqual({ ...person, email: null });
  });

  it("strips what it doesn't know (a plain z.object); strict, the new field would fail the whole account", () => {
    expect(productionMeSchema.def.catchall).toBeUndefined();
    expect(productionMeSchema.strict().safeParse(THIS_NODE.added).error?.issues.map((issue) => issue.code)).toEqual(["unrecognized_keys"]);
  });

  it("is what an email object broke (the shape this release first sent): never sent now", () => {
    const read = productionMeSchema.safeParse({ ...person, email: { address: "ana.added@example.com", source: "added" } });
    expect(read.error?.issues.map((issue) => [issue.path.join("."), issue.code])).toEqual([["email", "invalid_type"]]);
  });
});

// termsAgreed: a node from before it (2026-10-19) sends none, and this page reads that as agreed. termsChanged: a node
// from before it (2026-10-21) sends none, and nothing is said of a change. announcements: none sent (a node from before
// them) is none. credits: none sent (paid credits off, or a node from before them) is null.
const agreed = { tier: "free" as const, tierLimits: TIER_LIMITS.free, termsAgreed: true, termsChanged: false, announcements: [], credits: null, sharedActivity: false };

describe("this node, this page", () => {
  it("reads the address and where it came from as one email", () => {
    expect(meSchema.parse(THIS_NODE.added)).toEqual({ ...person, ...agreed, email: { address: "ana.added@example.com", source: "added" } });
    expect(meSchema.parse(THIS_NODE.discord)).toEqual({ ...person, ...agreed, email: { address: "ana@example.com", source: "discord" } });
    expect(meSchema.parse(THIS_NODE.none)).toEqual({ ...person, ...agreed, email: null });
  });

  it("reads whether they agreed to the Terms as they are now; none sent (an older node) is agreed", () => {
    expect(meSchema.parse({ ...THIS_NODE.discord, termsAgreed: false }).termsAgreed).toBe(false);
    expect(meSchema.parse({ ...THIS_NODE.discord, termsAgreed: true }).termsAgreed).toBe(true);
    expect(meSchema.parse(THIS_NODE.discord).termsAgreed).toBe(true);
  });

  it("reads whether they agreed to an earlier version only; none sent (an older node) says nothing changed", () => {
    expect(meSchema.parse({ ...THIS_NODE.discord, termsAgreed: false, termsChanged: true })).toMatchObject({ termsAgreed: false, termsChanged: true });
    expect(meSchema.parse({ ...THIS_NODE.discord, termsAgreed: false, termsChanged: false })).toMatchObject({ termsAgreed: false, termsChanged: false });
    expect(meSchema.parse({ ...THIS_NODE.discord, termsAgreed: false })).toMatchObject({ termsAgreed: false, termsChanged: false });
  });

  it("reads paid credits: the balance, the plan and the store; a balance not read just now is null; a malformed one is none", () => {
    const store = "https://discord.com/application-directory/1/store";
    const plan = { left: 300, renewsAt: "2026-11-28T00:00:00.000Z", endsAt: null };
    const parsed = meSchema.parse({ ...THIS_NODE.discord, credits: { balance: 1240, plan, store } });
    expect(parsed.credits).toEqual({ balance: 1240, plan: { ...plan, tier: "plus", provider: "discord" }, store, products: null });
    expect(parsed.tier).toBe("plus");
    expect(parsed.tierLimits).toEqual(TIER_LIMITS.plus);
    expect(meSchema.parse({ ...THIS_NODE.discord, credits: { balance: null, plan: null, store } }).credits).toEqual({ balance: null, plan: null, store, products: null });
    expect(meSchema.parse({ ...THIS_NODE.discord, credits: { balance: "lots" } }).credits).toBeNull();
  });

  it("reads Pro plan tier, Stripe provider, and optional pro product link", () => {
    const store = "https://discord.com/application-directory/1/store";
    const plan = { tier: "pro" as const, provider: "stripe" as const, left: 2200, renewsAt: "2026-12-28T00:00:00.000Z", endsAt: null };
    const products = { pack500: "p500", pack1000: "p1000", pack2500: "p2500", plan: "plan", pro: "pro" };
    const parsed = meSchema.parse({ ...THIS_NODE.discord, tier: "pro", tierLimits: TIER_LIMITS.pro, credits: { balance: 2200, plan, store, products } });
    expect(parsed.tier).toBe("pro");
    expect(parsed.tierLimits).toEqual(TIER_LIMITS.pro);
    expect(parsed.credits?.plan).toEqual(plan);
    expect(parsed.credits?.products).toEqual(products);
  });

  it("reads a source it doesn't know (a later node's) without failing, and doesn't call it Discord's", () => {
    expect(meSchema.parse({ ...THIS_NODE.discord, emailSource: "sso" }).email).toEqual({ address: "ana@example.com", source: "added" });
  });
});

describe("production's node, this page", () => {
  it("reads an address without emailSource as Discord's, and none as none", () => {
    expect(meSchema.parse(PRODUCTION_NODE.discord)).toEqual({ ...person, ...agreed, email: { address: "ana@example.com", source: "discord" } });
    expect(meSchema.parse(PRODUCTION_NODE.none)).toEqual({ ...person, ...agreed, email: null });
    expect(meSchema.parse(PRODUCTION_NODE.bare)).toEqual({ id: "300000000000000031", name: "Ana", avatarUrl: null, email: null, ...agreed });
  });
});

describe("production's node, production's page (the baseline)", () => {
  it("reads as it always has", () => {
    expect(productionMeSchema.parse(PRODUCTION_NODE.discord)).toEqual(PRODUCTION_NODE.discord);
    expect(productionMeSchema.parse(PRODUCTION_NODE.none)).toEqual(PRODUCTION_NODE.none);
    expect(productionMeSchema.parse(PRODUCTION_NODE.bare)).toEqual(PRODUCTION_NODE.bare);
  });
});

 it("reads each product link without losing an older server's wallet", () => {
  const products = { pack500: "p500", pack1000: "p1000", pack2500: "p2500", plan: "plan" };
  expect(meSchema.parse({ ...THIS_NODE.discord, credits: { balance: 0, plan: null, store: "store", products } }).credits?.products).toEqual(products);
});
