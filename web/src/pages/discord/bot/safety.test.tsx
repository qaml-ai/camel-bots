import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SAFETY_KINDS, type SafetyKind } from "@shared/safety-limits";
import type { Bot } from "@/api/types";
import { flashRow } from "./invite-link";
import { SafetyForm, showSafetyStop } from "./safety";

vi.mock("@/api", async () => ({ ...await import("@/api/types"), api: {} }));
vi.mock("@/i18n", async original => {
  const actual = await original<typeof import("@/i18n")>();
  return { ...actual, useI18n: () => ({ t: actual.formatMessage, number: String }), T: ({ source }: { source: string }) => source };
});
vi.mock("./invite-link", () => ({ flashRow: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

function render(stop?: SafetyKind) {
  const bot = { id: "b1", name: "mochi", app: null } as Bot;
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <SafetyForm bot={bot} box={{ current: null }} opening={{ stop }} />
  </QueryClientProvider>);
}

it("opens on the per-minute rate with the runaway stops folded by default", () => {
  const html = render();
  expect(html).toContain("Moderation and role actions a minute");
  expect(html).toMatch(/aria-expanded="false"[^>]*>.*?Runaway-bot stops/);
  expect(html).not.toContain('id="safety-stop-members"');
});

it.each(SAFETY_KINDS)("opens the fold and flashes the requested %s row", stop => {
  const html = render(stop);
  expect(html).toMatch(/aria-expanded="true"[^>]*>.*?Runaway-bot stops/);
  const row = { scrollIntoView: vi.fn() };
  const id = `safety-stop-${stop}`;
  // The highlighted row fits inside the wider fold, with the same side padding in both layouts.
  expect(html).toMatch(/data-slot="collapsible-content"[^>]*class="[^"]*-mx-2/);
  expect(html).toMatch(new RegExp(`id="${id}" class="[^"]* px-2 `));
  vi.stubGlobal("document", { getElementById: (target: string) => target === id ? row : null });
  showSafetyStop(stop);
  expect(row.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "center" });
  expect(flashRow).toHaveBeenCalledExactlyOnceWith(id);
});
