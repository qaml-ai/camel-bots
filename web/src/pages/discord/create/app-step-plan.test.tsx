// @vitest-environment jsdom
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { afterEach, expect, it, vi } from "vitest";
import { CAMEL_BOT, meSchema } from "@/api/types";
import { flowSteps, KINDS } from "@/lib/create-flow";
import { openPaywall } from "@/lib/paywall";
import { ownAppLimit } from "@/lib/own-app-room";
import { renderWithClient } from "@/test/render";
import { AppStep } from "./app-step";

// Choosing your own app on the create flow's step 2 when the plan has no room for one (lib/own-app-room.ts): the paywall
// opens on the byob refusal's counts, and the flow stays on Camel's app, so Discord's developer site never comes up.
vi.mock("@/api/queries", () => ({ useCamelBot: () => CAMEL_BOT }));
vi.mock("@/lib/paywall", () => ({ openPaywall: vi.fn() }));
vi.mock("./scene-carousel", () => ({ SceneCarousel: () => null }));
// The comparison renders in place, open or not: its Use your own app is pressed without opening it first.
vi.mock("@/components/ui/dialog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/dialog")>(),
  DialogContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/i18n", () => {
  const format = (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
  return { translate: format, useI18n: () => ({ locale: "en", t: format }), T: ({ source }: { source: string }) => format(source) };
});
afterEach(() => vi.clearAllMocks());

const look = { emoji: "🧠", color: "#000" };
const meOn = (tier: "free" | "plus", counted: number, unused = 0) =>
  meSchema.parse({ id: "u1", name: "Rowan", tier, ownApps: { counted, unused, limit: tier === "free" ? 1 : 5 } });

function step(me: ReturnType<typeof meOn>) {
  const onApp = vi.fn();
  const limit = ownAppLimit(me, undefined, { reuse: true });
  const view = renderWithClient(
    <AppStep app="camel" onApp={onApp} name="brainy" appName="Brainy" look={look} emoji="🧠" connected={null} kind={KINDS.trivia} me={me} nav={null} limit={limit} />,
  );
  const own = view.querySelector<HTMLInputElement>('input[type="radio"][value="own"]')!;
  const badge = own.closest("label")!.querySelector("[data-slot=plan-badge]")?.textContent ?? null;
  return { view, onApp, limit, own, badge };
}

it("Free with room: no badge, and choosing your own app goes on to its setup", () => {
  const { onApp, own, badge } = step(meOn("free", 0));
  expect(badge).toBeNull();
  flushSync(() => own.click());
  expect(onApp).toHaveBeenCalledWith("own");
  expect(openPaywall).not.toHaveBeenCalled();
});

it("Free at its one app: the Plus badge, and choosing your own app opens the paywall on the refusal's counts instead of the setup", () => {
  const { onApp, limit, own, badge } = step(meOn("free", 1));
  expect(badge).toBe("Plus");
  flushSync(() => own.click());
  expect(openPaywall).toHaveBeenCalledWith("byob_limit", undefined, limit, "create_flow");
  expect(limit).toMatchObject({ resource: "byob", tier: "free", limit: 1, current: 1, upgradeTier: "plus" });
  // The flow wasn't told: it stays on Camel's app, whose steps have no connect step.
  expect(onApp).not.toHaveBeenCalled();
  expect(own.checked).toBe(false);
  expect(flowSteps("camel")).not.toContain("connect");
});

it("Free at its one app: Use your own app in the comparison opens the paywall too", () => {
  const { view, onApp } = step(meOn("free", 1));
  const button = [...view.querySelectorAll("button")].find((candidate) => candidate.textContent === "Use your own app")!;
  flushSync(() => button.click());
  expect(openPaywall).toHaveBeenCalledWith("byob_limit", undefined, expect.objectContaining({ upgradeTier: "plus" }), "create_flow");
  expect(onApp).not.toHaveBeenCalled();
});

it("Plus with room: no badge, and choosing your own app goes on to its setup", () => {
  const { onApp, own, badge } = step(meOn("plus", 1));
  expect(badge).toBeNull();
  flushSync(() => own.click());
  expect(onApp).toHaveBeenCalledWith("own");
  expect(openPaywall).not.toHaveBeenCalled();
});

it("Plus at its five apps: the Pro badge, and the paywall recommends Pro", () => {
  const { onApp, limit, own, badge } = step(meOn("plus", 5));
  expect(badge).toBe("Pro");
  flushSync(() => own.click());
  expect(openPaywall).toHaveBeenCalledWith("byob_limit", undefined, limit, "create_flow");
  expect(limit).toMatchObject({ tier: "plus", limit: 5, current: 5, requiredTier: "pro", upgradeTier: "pro" });
  expect(onApp).not.toHaveBeenCalled();
});

it("Plus at its five apps with one running no bot: that app is room, so your own app goes on to the setup, which offers it", () => {
  const { onApp, own, badge } = step(meOn("plus", 5, 1));
  expect(badge).toBeNull();
  flushSync(() => own.click());
  expect(onApp).toHaveBeenCalledWith("own");
});
