import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicBotPage } from "./public-bot-page";

const bot = { name: "mochi", avatarEmoji: null as string | null, avatarColor: null as string | null, picture: null as string | null, about: null as string | null, commands: [] as { name: string; description: string }[], asks: ["recordVoice"] };
const commands = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `/mochi c${index + 1}`, description: `Command ${index + 1}` }));
const page = vi.hoisted(() => ({ bot: null as unknown, ownApp: undefined as boolean | undefined }));
vi.mock("@/api", () => ({ api: {}, ApiError: class extends Error {} }));
vi.mock("@/api/queries", () => ({ errorText: () => "error" }));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: { code: "demo", addUrl: "/b/demo/add?t=sealed-page", bot: page.bot, ownApp: page.ownApp } }),
  useMutation: () => ({}),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, ...rest }: { to: string; params: { code: string }; children: unknown }) => <a href={to.replace("$code", params.code)} {...rest}>{children as never}</a>,
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({ locale: "en", t: (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name])) }) }));
vi.mock("@/pages/discord/bot/people", () => ({ ModalX: () => null }));

beforeEach(() => {
  page.bot = { ...bot };
  page.ownApp = undefined;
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

it("counts a line nobody can see as empty: zero-width and format characters, lone marks, the Hangul and Braille blanks", () => {
  page.bot = { ...bot, about: "Rolls dice.\n\u200b\n\u3164\n\u2800\n\ufeff \u3000\n\u2060\u00ad\n\uffa0\u115f\u1160\n\u034f\u034f\n\u0300\u0301\nFlips coins." };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain('<p class="ab-desc">Rolls dice.\n\nFlips coins.</p>');
  // Nothing anyone can see: our quiet words instead.
  page.bot = { ...bot, about: "\u200b\n\u3164\n\u2800\u2028\u200d" };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain('<p class="ab-desc ab-desc-none">A Discord bot made with camelBots.</p>');
});

it("keeps at most six line breaks in its maker's About, whatever the break: the rest are spaces", () => {
  const lines = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}`);
  const kept = '<p class="ab-desc">Line 1\nLine 2\nLine 3\nLine 4\nLine 5\nLine 6\nLine 7 Line 8 Line 9 Line 10</p>';
  // Unicode's own line and paragraph separators, and the old ones, are breaks too.
  for (const separator of ["\n", "\r\n", "\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) {
    page.bot = { ...bot, about: lines.join(separator) };
    expect(renderToStaticMarkup(<PublicBotPage code="demo" />), JSON.stringify(separator)).toContain(kept);
  }
});

it("has words for every ability the server can ask for (src/discord/public-consent.ts)", () => {
  const source = readFileSync(path.resolve(import.meta.dirname, "../../../src/discord/public-consent.ts"), "utf8");
  const list = source.match(/PUBLIC_CAPABILITIES = \{([\s\S]*?)\} as const/)?.[1] ?? "";
  const names = [...list.matchAll(/(\w+): "/g)].map((match) => match[1]!);
  expect(names.length).toBeGreaterThan(20);
  // One by one: a name without words would drop out, and a bot asking only for it would look as if it asks for nothing.
  for (const name of names) {
    page.bot = { ...bot, asks: [name] };
    expect(renderToStaticMarkup(<PublicBotPage code="demo" />), name).toContain("2 permissions");
  }
  page.bot = { ...bot, asks: names };
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain(`${names.length + 1} permissions`);
});

it("says who can see what it reads, with its name, in the normal colour", () => {
  expect(renderToStaticMarkup(<PublicBotPage code="demo" />)).toContain("<p>The person who made mochi can see the messages it reads there.</p>");
});

it("links its Terms of Service and Privacy Policy above Report", () => {
  const html = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(html).toMatch(/<ul class="ab-links"><li><a href="\/b\/demo\/terms" class="ab-focus">.*Terms of Service<\/a><\/li><li><a href="\/b\/demo\/privacy" class="ab-focus">.*Privacy Policy<\/a><\/li><li><button type="button" class="ab-focus">.*Report this bot<\/button><\/li><\/ul>/);
});

it("on its own app, says what's true there: its own name on Discord's screen, and taken out like any app", () => {
  const camel = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(camel).toContain("Discord will show the name camelBot.");
  expect(camel).toContain("/camel remove");
  page.ownApp = true;
  const own = renderToStaticMarkup(<PublicBotPage code="demo" />);
  expect(own).toContain("Discord will show mochi&#x27;s own name. You need the Manage Server permission. It works in every channel it can see.");
  expect(own).toContain("To take it out, remove it in Server Settings, under Integrations, like any other app.");
  expect(own).not.toContain("the name camelBot");
  expect(own).not.toContain("/camel remove");
  expect(own).toContain("<p>The person who made mochi can see the messages it reads there.</p>");
  // No channel to pick: its own app goes into every channel it can see.
  expect(own).toContain("Read and send messages in every channel it can see");
  expect(own).not.toContain("the channels you pick");
});
