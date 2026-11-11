import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { COUNT_FROM, TextEditDialog, textLength } from "./text-edit";

const bot = { name: "mochi", avatarEmoji: "🎲", avatarColor: null, picture: null, about: null, commands: [], asks: [] };
const state = vi.hoisted(() => ({ current: {} as Record<string, unknown>, error: null as unknown }));
vi.mock("@/api", () => ({ api: {} }));
vi.mock("@/api/queries", () => ({ errorText: (error: Error) => error.message }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => state.current,
  useMutation: () => ({ mutate: () => {}, reset: () => {}, isPending: false, error: state.error }),
  useQueryClient: () => ({}),
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({
  t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])),
  number: (value: number) => new Intl.NumberFormat("en-US").format(value),
}) }));
// The window's parts, drawn in place: Radix's own would draw nothing outside a browser.
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div role="dialog">{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../people", () => ({ ModalX: () => null }));
vi.mock("../public-link", () => ({ publicLinkKey: (id: string) => ["bots", id, "public-link"] }));

const render = (kind: "terms" | "privacy", edited: boolean) =>
  renderToStaticMarkup(<TextEditDialog bot={{ id: "bot_mochi", name: "mochi" }} code="demo" kind={kind} edited={edited} open onClose={() => {}} />);
const loaded = (kind: "terms" | "privacy", text: string | null) => {
  state.current = { data: { code: "demo", ownApp: false, bot, kind, text, updatedAt: "2026-11-10",
    ...(text === null ? { facts: { storage: "server", sharedData: false, messages: "all", dms: false, history: false, members: false, presence: false, listen: false, recordVoice: false } } : {}) } };
};
beforeEach(() => {
  state.error = null;
  loaded("terms", null);
});

it("starts from the ready-made text in the owner's language, says what plain text does, and has nothing to save yet", () => {
  const html = render("terms", false);
  expect(html).toContain("<h2>Edit Terms of Service</h2>");
  expect(html).toContain("Anyone can read this. Plain text: a short line on its own becomes a heading.");
  expect(html).toMatch(/<textarea[^>]*>Using mochi\n\nmochi is a Discord bot made with camelAI\./);
  expect(html).not.toContain("Use the ready-made one");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
  expect(html).not.toMatch(/of 20,000 characters/);
  loaded("privacy", null);
  expect(render("privacy", false)).toMatch(/<textarea[^>]*>What mochi sees\n\n/);
});

it("starts from its owner's text once they wrote one, and offers the ready-made one back", () => {
  loaded("privacy", "Dice Goblins privacy notice\n<b>We keep little.</b>");
  const html = render("privacy", true);
  expect(html).toContain("&lt;b&gt;We keep little.&lt;/b&gt;</textarea>");
  expect(html).toContain(">Use the ready-made one</button>");
});

it("counts near the 20,000 cap, and past it says what to do", () => {
  loaded("terms", "a".repeat(COUNT_FROM - 1));
  expect(render("terms", true)).not.toContain("characters");
  loaded("terms", "a".repeat(18_500));
  expect(render("terms", true)).toContain("18,500 of 20,000 characters");
  loaded("terms", "a".repeat(20_500));
  const html = render("terms", true);
  expect(html).toContain("Shorten it to 20,000 characters. It has 20,500.");
  expect(html).toContain('aria-invalid="true"');
});

it("shows the server's refusal in the window", () => {
  state.error = new Error("The camelBots team turned off mochi's link. Ask in the camelAI server if you think that's wrong.");
  expect(render("terms", false)).toMatch(/<p role="alert"[^>]*>The camelBots team turned off mochi&#x27;s link\./);
});

it("waits for the text, and says when it couldn't load it", () => {
  state.current = { isLoading: true };
  expect(render("terms", false)).toContain('aria-busy="true"');
  state.current = { isError: true, error: new Error("Couldn't reach the server.") };
  const html = render("terms", false);
  expect(html).toContain("Couldn&#x27;t reach the server.");
  expect(html).toContain(">Try again</button>");
  expect(html).not.toContain("<textarea");
});

it("counts characters as the server will: cleaned up, and as they are past twice the cap", () => {
  expect(textLength(" a\r\n\r\n\r\n\u200bb ")).toBe(4);
  expect(textLength("e\u0301")).toBe(1);
  expect(textLength("x".repeat(40_001))).toBe(40_001);
});
