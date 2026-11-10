import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicBotPage } from "./public-bot-page";

const bot = { name: "mochi", avatarEmoji: null as string | null, avatarColor: null as string | null, picture: null, about: null as string | null, commands: [], asks: ["recordVoice"] };
const page = vi.hoisted(() => ({ bot: null as unknown }));
vi.mock("@/api", () => ({ api: {}, ApiError: class extends Error {} }));
vi.mock("@/api/queries", () => ({ errorText: () => "error" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { code: "demo", addUrl: "/b/demo/add?t=sealed-page", bot: page.bot } }),
  useMutation: () => ({}),
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({ locale: "en", t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) }) }));
vi.mock("@/pages/discord/bot/people", () => ({ ModalX: () => null }));

beforeEach(() => {
  page.bot = { ...bot };
});

it("reviews the abilities and uses the page-issued Add URL", () => {
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("Record voice");
  expect(html).toContain("Reads and sends messages, and 1 more.");
  expect(html).toContain('href="/b/demo/add?t=sealed-page"');
  expect(html).not.toContain('href="/b/demo/add"');
  expect(html).toContain('href="/b/demo/make"');
});

it("tints the page with the bot's colour only when it is one", () => {
  page.bot = { ...bot, avatarColor: "#23a55a" };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain("--ab-tint:#23a55a");
  // The owner picks the colour: anything but #rrggbb never reaches a style.
  page.bot = { ...bot, avatarColor: "red;background:url(https://example.com/x)" };
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).not.toContain("--ab-tint");
  expect(html).not.toContain("example.com");
});

it("says what it is when its maker wrote nothing, and shows its own words as text", () => {
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain("A Discord bot made with camelBots.");
  page.bot = { ...bot, about: "<img src=x onerror=alert(1)> Rolls dice" };
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; Rolls dice");
  expect(html).not.toContain("<img src=x");
});
