import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicBotPage } from "./public-bot-page";

const bot = { name: "mochi", avatarEmoji: null as string | null, avatarColor: null as string | null, picture: null as string | null, about: null as string | null, commands: [] as { name: string; description: string }[], asks: ["recordVoice"] };
const commands = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `/mochi c${index + 1}`, description: `Command ${index + 1}` }));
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
  // Open from the start, with no note claiming Discord asks about each one (it has no permission for some).
  expect(html).toMatch(/<details class="ab-card ab-fold" open="">/);
  expect(html).not.toContain("Discord's screen asks you");
  expect(html).toContain('href="/b/demo/add?t=sealed-page"');
  expect(html).not.toContain('href="/b/demo/add"');
  expect(html).toContain('href="/b/demo/make"');
});

it("asks for nothing more: one flat line, nothing to open", () => {
  page.bot = { ...bot, asks: [] };
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).not.toContain("<details");
  expect(html).toContain('<p class="ab-card ab-fold-flat">Read and send messages in the channels you pick</p>');
  expect(html).not.toMatch(/\d permissions?</);
});

it("shows all seven commands at once, never Show 1 more; eight show six and Show 2 more", () => {
  page.bot = { ...bot, commands: commands(7) };
  let html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("/mochi c7");
  expect(html).not.toMatch(/Show \w+ more/);
  page.bot = { ...bot, commands: commands(8) };
  html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("/mochi c6");
  expect(html).not.toContain("/mochi c7");
  expect(html).toContain("Show 2 more");
});

it("draws the picture on the brand's colour when the bot has none, and the banner the brand's with a picture", () => {
  page.bot = { ...bot, avatarEmoji: "🧪" };
  let html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain("background:var(--brand)");
  expect(html).not.toContain("--ab-tint");
  // An uploaded picture: the emoji's colour is one nobody sees, so it tints nothing.
  page.bot = { ...bot, avatarColor: "#23a55a", picture: "https://cdn.example/mochi.png" };
  html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).not.toContain("--ab-tint");
  expect(html).not.toContain("#23a55a");
});

it("draws /camel remove as Discord's command pill", () => {
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toMatch(/<span class="[^"]*bg-dc-mention[^"]*">\/camel remove<\/span>/);
  expect(html).not.toContain("<code>");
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

it("says what it is when its maker wrote nothing, quietly, and shows its own words as text", () => {
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain('<p class="ab-desc ab-desc-none">A Discord bot made with camelBots.</p>');
  page.bot = { ...bot, about: " \n \n" };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain("A Discord bot made with camelBots.");
  page.bot = { ...bot, about: "<img src=x onerror=alert(1)> Rolls dice" };
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toContain('<p class="ab-desc">&lt;img src=x onerror=alert(1)&gt; Rolls dice</p>');
  expect(html).not.toContain("<img src=x");
  expect(html).not.toContain("A Discord bot made with camelBots.");
});

it("trims its maker's About and keeps at most one empty line in a row", () => {
  page.bot = { ...bot, about: "\n  Rolls dice.\r\n\r\n\r\n \n\nFlips coins.\n\nKeeps score.  \n\n\n" };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain('<p class="ab-desc">Rolls dice.\n\nFlips coins.\n\nKeeps score.</p>');
});
