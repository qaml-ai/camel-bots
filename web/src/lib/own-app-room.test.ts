import { expect, it, vi } from "vitest";
import { meSchema } from "@/api/types";
import { ownAppLimit } from "./own-app-room";

vi.mock("./paywall", () => ({ openPaywall: vi.fn() }));

const me = (tier: "free" | "plus" | "pro", ownApps?: { counted: number; unused: number; limit: number | null }) =>
  meSchema.parse({ id: "u1", name: "Rowan", tier, ...(ownApps ? { ownApps } : {}) });
const app = (status: "ready" | "needs_token" | "deleted", botId: string | null = null) => ({ status, botId });

it("Free has no room: the refusal's counts recommend Plus", () => {
  expect(ownAppLimit(me("free", { counted: 0, unused: 0, limit: 0 }))).toMatchObject({ resource: "byob", tier: "free", limit: 0, current: 0, requiredTier: "plus", upgradeTier: "plus" });
});

it("Plus has room for one, then recommends Pro; Pro full has no plan to recommend", () => {
  expect(ownAppLimit(me("plus", { counted: 0, unused: 0, limit: 1 }))).toBeNull();
  expect(ownAppLimit(me("plus", { counted: 1, unused: 0, limit: 1 }))).toMatchObject({ requiredTier: "pro", upgradeTier: "pro" });
  expect(ownAppLimit(me("pro", { counted: 5, unused: 0, limit: 5 }))).toMatchObject({ requiredTier: null, upgradeTier: null });
});

it("nothing is said without the server's word, or where plan limits don't apply", () => {
  expect(ownAppLimit(undefined)).toBeNull();
  expect(ownAppLimit(me("free"))).toBeNull();
  expect(ownAppLimit(me("free", { counted: 3, unused: 0, limit: null }))).toBeNull();
});

it("an app that runs no bot is room where the bot can go on it (reuse), not for connecting another", () => {
  const full = me("plus", { counted: 1, unused: 1, limit: 1 });
  expect(ownAppLimit(full, undefined, { reuse: true })).toBeNull();
  expect(ownAppLimit(full)).toMatchObject({ upgradeTier: "pro" });
});

it("the apps as listed now count over /api/me's (one connected or removed since), deleted ones not at all", () => {
  const stale = me("plus", { counted: 0, unused: 0, limit: 1 });
  expect(ownAppLimit(stale, [app("ready", "bot_1")], { reuse: true })).toMatchObject({ current: 1, upgradeTier: "pro" });
  expect(ownAppLimit(stale, [app("ready")], { reuse: true })).toBeNull();
  expect(ownAppLimit(me("plus", { counted: 1, unused: 0, limit: 1 }), [app("deleted", "bot_1")])).toBeNull();
  expect(ownAppLimit(stale, [app("needs_token")], { reuse: true })).toMatchObject({ current: 1 });
});
