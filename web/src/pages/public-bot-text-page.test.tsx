import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { PublicBotTextPage } from "./public-bot-text-page";

const bot = { name: "mochi", avatarEmoji: "🎲", avatarColor: null as string | null, picture: null as string | null, about: null, commands: [], asks: [] };
const facts = { storage: "server", sharedData: false, messages: "all", dms: false, history: true, members: false, presence: false, listen: false, recordVoice: false };
const page = vi.hoisted(() => ({ query: {} as Record<string, unknown>, said: [] as string[] }));
vi.mock("@/api", () => ({ api: {}, ApiError: class extends Error { status = 404; } }));
vi.mock("@/api/queries", () => ({ errorText: () => "error" }));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => page.query, useMutation: () => ({}) }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, params, children, activeOptions: _, ...rest }: { to: string; params: { code: string }; children: unknown; activeOptions?: unknown }) =>
    <a href={to.replace("$code", params.code)} {...rest}>{children as never}</a>,
}));
vi.mock("@/i18n", () => ({ useI18n: () => ({
  locale: "en",
  t: (key: string, values: Record<string, unknown> = {}) => (page.said.push(key), key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]))),
  date: (value: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", options).format(new Date(value)),
}) }));
vi.mock("@/pages/discord/bot/people", () => ({ ModalX: () => null }));

const loaded = (kind: "terms" | "privacy", text: string | null, more: Record<string, unknown> = {}) => {
  page.query = { status: "success", data: { code: "demo", ownApp: false, bot, kind, text, updatedAt: "2026-11-10", ...(text === null && kind === "privacy" ? { facts } : {}), ...more } };
};
beforeEach(() => {
  page.said = [];
  loaded("terms", null);
});

it("shows the ready-made Terms: the way back, Terms and Privacy, the title, the date, its sections, and the footer's links", () => {
  const html = renderToStaticMarkup(<PublicBotTextPage code="demo" kind="terms" />);
  expect(html).toMatch(/<a href="\/b\/demo" class="ab-back ab-focus" aria-label="Back to mochi">/);
  expect(html).toContain('<a href="/b/demo/terms" class="ab-doc-tab ab-focus" aria-current="page">Terms</a>');
  expect(html).toContain('<a href="/b/demo/privacy" class="ab-doc-tab ab-focus">Privacy</a>');
  expect(html).toContain('<h1 id="ab-doc-title" tabindex="-1">Terms of Service</h1>');
  // The day it names, wherever the reader is.
  expect(html).toContain('<p class="ab-updated">Last updated November 10, 2026</p>');
  expect(html).toContain("<h2>Using mochi</h2><p>mochi is a Discord bot made with camelAI.");
  expect(html).toContain("<h2>Contact</h2>");
  // Its first heading, and "Privacy Policy" in its sentence: a link to the bot's own Privacy Policy, in the reader's language.
  expect(html).toContain('<div class="ab-prose-text"><h2>Using mochi</h2>');
  expect(html).toContain('What you send to mochi stays yours. The <a href="/b/demo/privacy" class="ab-link ab-focus">Privacy Policy</a> says what mochi sees and keeps.');
  expect(html).not.toContain("Written by");
  expect(html).not.toContain("ab-theirs");
  expect(html).toMatch(/<nav class="ab-foot-links" aria-label="About this page"><a href="\/b\/demo\/terms"[^>]*>Terms<\/a><a href="\/b\/demo\/privacy"[^>]*>Privacy<\/a><button type="button" class="ab-focus">Report this bot<\/button><\/nav>/);
  expect(html).toContain('href="/b/demo/make"');
  // Each sentence through the catalogue: the reader's language.
  expect(page.said).toContain("{name} is a Discord bot made with camelAI.");
  expect(page.said).toContain("If something looks wrong, use Report this bot below.");
});

it("shows the ready-made Privacy Policy from the facts, with our own policy's address as its one link", () => {
  loaded("privacy", null);
  const html = renderToStaticMarkup(<PublicBotTextPage code="demo" kind="privacy" />);
  expect(html).toContain('<a href="/b/demo/privacy" class="ab-doc-tab ab-focus" aria-current="page">Privacy</a>');
  expect(html).toContain("<h2>What mochi sees</h2>");
  expect(html).toContain("It can read past messages in the channels it works in.");
  expect(html).not.toContain("It can receive DMs you send it.");
  expect(html).toContain("Each server&#x27;s data is kept apart.");
  expect(html).toContain("They also see the server&#x27;s name and your Discord name if you add mochi to a server.");
  expect(html).toContain('<a class="ab-link ab-focus" href="https://camelai.com/bot/privacy" target="_blank" rel="noreferrer">camelai.com/bot/privacy</a>');
  // On its own app: the servers it's in, not who added it.
  loaded("privacy", null, { ownApp: true });
  expect(renderToStaticMarkup(<PublicBotTextPage code="demo" kind="privacy" />)).toContain("They also see the names of the servers mochi is in.");
});

it("shows its owner's text as plain text, says who wrote it under the date, and never makes a link of it", () => {
  const text = "Dice Goblins privacy notice\nWe keep little.\n\n<a href=\"https://evil.example\">Claim Nitro</a> https://evil.example\n<script>alert(1)</script>\nEmail privacy@dicegoblins.gg\n\n## What we keep\n- **Your rolls**\n- [The Privacy Policy](https://evil.example) says what mochi sees and keeps.";
  loaded("privacy", text, { updatedAt: "2026-11-09" });
  const html = renderToStaticMarkup(<PublicBotTextPage code="demo" kind="privacy" />);
  expect(html).toContain('<p class="ab-updated">Last updated November 9, 2026</p><p class="ab-updated ab-by">Written by mochi&#x27;s maker, not camelAI.</p>');
  expect(html).toContain('<div class="ab-prose-text ab-theirs"><h2>Dice Goblins privacy notice</h2><p>We keep little.</p>');
  expect(html).toContain("<p>&lt;a href=&quot;https://evil.example&quot;&gt;Claim Nitro&lt;/a&gt; https://evil.example\n&lt;script&gt;alert(1)&lt;/script&gt;\nEmail privacy@dicegoblins.gg</p>");
  // Pasted Markdown: a heading and a list of its words, still never a link.
  expect(html).toContain("<h2>What we keep</h2><ul><li>Your rolls</li><li>[The Privacy Policy](https://evil.example) says what mochi sees and keeps.</li></ul></div>");
  // And whose they are again after the last of them.
  expect(html).toContain('</ul></div><p class="ab-updated ab-by-end">Written by mochi&#x27;s maker, not camelAI.</p>');
  expect(html).not.toContain('href="https://evil.example"');
  expect(html).not.toContain('href="/b/demo/privacy" class="ab-link');
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("camelai.com/bot/privacy");
  // Not our words: none of the ready-made sentences.
  expect(page.said).not.toContain("What {name} sees");
});

it("is the About page's calm card when the link stopped working, with no links to the texts", async () => {
  const { ApiError } = await import("@/api");
  page.query = { status: "error", isError: true, error: new ApiError(404, "link_off", "This link doesn't work anymore.") };
  const html = renderToStaticMarkup(<PublicBotTextPage code="gone" kind="terms" />);
  expect(html).toContain("This link doesn&#x27;t work anymore");
  expect(html).toContain('href="/new?ref=public-link-off"');
  expect(html).not.toContain("ab-foot-links");
  expect(html).not.toContain("Report this bot");
});

it("keeps Terms and Privacy while the text loads", () => {
  page.query = { status: "pending" };
  const html = renderToStaticMarkup(<PublicBotTextPage code="demo" kind="privacy" />);
  expect(html).toContain('aria-busy="true"');
  expect(html).toContain('<a href="/b/demo/privacy" class="ab-doc-tab ab-focus" aria-current="page">Privacy</a>');
});
