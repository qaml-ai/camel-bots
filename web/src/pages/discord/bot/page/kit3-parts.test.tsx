import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PageNode } from "@shared/pages";
import type { PageMentions } from "@/api/pages";
import { KIT3_TREES, kit3Data } from "@/api/mock/pages-kit3";
import { axisRange, cutTo, dateTicks, thinned, xLabels } from "./chart";
import { fieldSpans, messageShape } from "./discord-message";
import { slicesOf } from "./donut";
import { PageHostProvider, type DataState } from "./host";
import { PAGE_ICON_NAMES, pageIconOf } from "./icons";
import { chatTime, discordTimestamp, isOnlyEmoji, Markdown, relativeTime } from "./markdown-view";
import { parseMarkdown } from "./markdown";
import { MentionsContext, mergeMentions } from "./mentions";
import { defaultAvatarIndex } from "./cells";
import { PageView } from "./render";
import { html, lit, ready, testHost, treeOf } from "./test-host";

/** Kit 3 as the page draws it (docs/design/pages.md, Kit 3): charts, folds, icons, messages, `unless`, cards and units. */

const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const row = (...path: Array<string | number>) => ({ row: path });
const node = (t: string, p: Record<string, unknown> = {}, c?: unknown[], extra: Record<string, unknown> = {}) => ({ t, p, ...(c ? { c } : {}), ...extra }) as unknown as PageNode;
const text = (words: string, p: Record<string, unknown> = {}) => node("Text", p, [lit(words)]);
const tree = (kids: PageNode[], fetches = 2) => treeOf(kids, Array.from({ length: fetches }, (_, i) => ({ name: `d${i}`, args: {} })));
const named = (value: unknown, mentions: PageMentions): DataState => ({ status: "ready", value, mentions });
const ID = { mika: "111111111111111111", gone: "999999999999999999", mods: "444444444444444444", oldRole: "888888888888888888", general: "333333333333333333", staff: "666666666666666666" };
const MENTIONS: PageMentions = { users: { [ID.mika]: "Mika" }, roles: { [ID.mods]: { name: "Moderators", color: 0x57f287 } }, channels: { [ID.general]: "general", [ID.staff]: null } };
const message = (value: unknown, mentions = MENTIONS) => html({ tree: tree([node("Message", { of: data(0, "m") })], 1), data: { 0: named({ m: value }, mentions) } });
/** Markdown drawn alone, in a page's surroundings. */
const md = (source: string, mentions: PageMentions = {}) => renderToStaticMarkup(<TooltipProvider><PageHostProvider value={testHost({ tree: tree([]) })}>
  <MentionsProbe mentions={mentions}><Markdown source={source} jumbo /></MentionsProbe>
</PageHostProvider></TooltipProvider>);
function MentionsProbe({ mentions, children }: { mentions: PageMentions; children: ReactNode }) {
  return <MentionsContext.Provider value={mentions}>{children}</MentionsContext.Provider>;
}

describe("donut charts (spec 3)", () => {
  const rows = [3, 9, 1, 7, 2, 8, 5, 4, 6].map((members, i) => ({ role: `R${i}`, members }));
  it("puts slices largest first, and the small ones past seven into one Other", () => {
    const slices = slicesOf(rows, "role", "members", "Other");
    expect(slices.map(slice => slice.name)).toEqual(["R1", "R5", "R3", "R8", "R6", "R7", "Other"]);
    expect(slices.at(-1)).toEqual({ name: "Other", value: 3 + 1 + 2, other: true });
    expect(slicesOf(rows.slice(0, 7), "role", "members", "Other")).toHaveLength(7);
  });
  it("counts nothing below 0 and names a row with no name by its place", () => {
    expect(slicesOf([{ members: -4 }, { role: "A", members: "12" }], "role", "members", "Other")).toEqual([{ name: "A", value: 12 }, { name: "1", value: 0 }]);
  });
  it("draws the ring as a named picture, the total in its middle, and a legend with values and shares", () => {
    const out = html({ tree: tree([node("Chart", { of: data(0), kind: lit("donut"), x: lit("role"), y: lit("members"), label: lit("Members by role") })], 1), data: { 0: ready([{ role: "Players", members: 900 }, { role: "Mods", members: 100 }]) } });
    expect(out).toContain('role="img" aria-label="Members by role"');
    expect(out).toContain(">1,000<");
    expect(out).toContain(">Total<");
    expect(out.match(/class="dash-donut-key/g)).toHaveLength(2);
    expect(out).toMatch(/Players<\/bdi><\/span><span class="dash-donut-value">900<\/span><span class="dash-donut-share">90%/);
    // A slice has no browser title: pointing at it puts it in the middle, and the legend says it all.
    expect(out).not.toContain("<title>");
  });
});

describe("stacked bars and x labels (spec 3, round 2)", () => {
  it("stacks each row's series in one bar, named by `names`, with the total in its tip", () => {
    const out = html({ tree: tree([node("Chart", { of: data(0), kind: lit("bar"), stacked: lit(true), x: lit("day"), y: lit(["a", "b"]), names: lit({ a: "#general" }) })], 1),
      data: { 0: ready([{ day: "Mon", a: 2, b: 3 }, { day: "Tue", a: 1, b: 0 }]) } });
    expect(out.match(/data-series="0"/g)).toHaveLength(2);
    expect(out.match(/data-series="1"/g)).toHaveLength(1);
    expect(out).toContain("#general</li>");
    expect(out).toContain(">b</li>");
    // A column's words, the total last, are in a list a screen reader alone gets (a picture's insides are never read);
    // the eye gets the app's tip, never the browser's title.
    expect(out).toContain('<ul class="sr-only"><li>Mon, #general: 2, b: 3, Total: 5</li><li>Tue, #general: 1, b: 0, Total: 1</li></ul>');
    expect(out).not.toMatch(/<(path|circle|text)[^>]*aria-label/);
    expect(out).not.toContain("<title>");
  });
  it("writes ISO dates and epoch ms short, in the viewer's language, and other values as they are", () => {
    expect(xLabels(["2026-11-01", "2026-11-02"], "en").short).toEqual(["Nov 1", "Nov 2"]);
    expect(xLabels(["2026-11-01", "2026-11-02"], "fr").short).toEqual(["1 nov.", "2 nov."]);
    const hours = [Date.UTC(2026, 10, 1, 14), Date.UTC(2026, 10, 1, 15)];
    expect(xLabels(hours, "en").short.every(label => /^\d{1,2}:00 (AM|PM)$/.test(label))).toBe(true);
    expect(xLabels(["2025-12-01", "2026-01-01", "2026-02-01"], "en").short).toEqual(["Dec 2025", "Jan 2026", "Feb 2026"]);
    expect(xLabels(["Mon", 3, null], "en").short).toEqual(["Mon", "3", ""]);
    expect(xLabels([5, 1e12], "en").short).toEqual(["5", "1000000000000"]);
  });
  it("thins labels evenly, always the first and the last, never two closer than one label", () => {
    expect(thinned(5, 50, 40)).toEqual([0, 1, 2, 3, 4]);
    const picks = thinned(30, 10, 42);
    expect(picks[0]).toBe(0);
    expect(picks.at(-1)).toBe(29);
    for (let i = 1; i < picks.length; i++) expect((picks[i]! - picks[i - 1]!) * 10).toBeGreaterThanOrEqual(42);
  });
  it("cuts a name too long for its bar with …", () => {
    expect(cutTo("Partnership", 40)).toBe("Part…");
    expect(cutTo("Help", 40)).toBe("Help");
  });
  it("writes a chart's numbers with the viewer's digit groups", () => {
    const out = html({ tree: tree([node("Chart", { of: data(0), kind: lit("line"), x: lit("d"), y: lit("n") })], 1), data: { 0: ready([{ d: "a", n: 60000 }, { d: "b", n: 120000 }]) } });
    expect(out).toContain(">40,000<");
    expect(out).toContain('<ul class="sr-only"><li>a: 60,000</li><li>b: 120,000</li></ul>');
    expect(out).not.toContain("<title>");
  });
});

describe("folds (spec 4)", () => {
  const fold = (kids: PageNode[], p: Record<string, unknown> = {}) => node("Section", { title: lit("Rules"), fold: lit(true), ...p }, kids);
  it("is closed when the page opens: a button that says so, and nothing inside drawn", () => {
    const out = html({ tree: tree([fold([text("Be kind.")], { description: lit("Read these first.") })]) });
    expect(out).toMatch(/<button type="button" class="dash-fold-head[^"]*" aria-expanded="false"/);
    expect(out).toContain(">Rules<");
    expect(out).toContain("Read these first.");
    expect(out).not.toContain("Be kind.");
    expect(out).toContain("inert");
  });
  it("fetches nothing inside it until it opens, like a hidden tab", () => {
    const asked: number[][] = [];
    html({ tree: tree([fold([node("Table", { of: data(1, "rows"), columns: lit([{ key: "a", label: "A" }]) })]), text("x", { when: data(0, "on") })]), data: { 0: ready({ on: true }) }, asked });
    expect(asked.flat()).not.toContain(1);
  });
  it("is a box on the page, and bare as a List's row: a FAQ", () => {
    expect(html({ tree: tree([fold([text("a")])]) })).toContain("dash-fold is-boxed");
    const faq = html({ tree: tree([node("List", { of: data(0) }, undefined, { row: node("Section", { title: row("q"), fold: lit(true) }, [node("Text", {}, [row("a")])]) })], 1), data: { 0: ready([{ q: "How?", a: "Like this." }, { q: "Why?", a: "Because." }]) } });
    expect(faq.match(/dash-fold is-bare/g)).toHaveLength(2);
    expect(faq.match(/dash-item has-fold|has-fold"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(faq).toContain(">How?<");
    expect(faq).not.toContain("Like this.");
  });
  it("draws its icon before its title", () => {
    expect(html({ tree: tree([fold([text("a")], { icon: lit("scroll-text") })]) })).toMatch(/dash-fold-head[\s\S]*<svg[^>]*dash-icon[^>]*dash-fold-icon[\s\S]*>Rules</);
  });
});

describe("icons (spec 5)", () => {
  it("knows every name of the list and nothing else", () => {
    expect([...PAGE_ICON_NAMES].sort()).toEqual(["users", "user", "user-plus", "user-minus", "user-check", "message-square", "messages-square", "hash", "at-sign", "shield", "shield-check",
      "shield-alert", "ban", "gavel", "ticket", "coins", "wallet", "gem", "gift", "party-popper", "trophy", "medal", "crown", "star", "heart", "flame", "zap", "sparkles", "target",
      "clock", "calendar", "timer", "hourglass", "trending-up", "trending-down", "activity", "server", "gamepad-2", "dice-5", "swords", "music", "mic", "bell", "megaphone", "mail",
      "book-open", "scroll-text", "circle-help", "info", "circle-check", "triangle-alert", "lock", "flag", "settings", "bot", "globe"].sort());
    expect(pageIconOf("trophy")).not.toBeNull();
    expect(pageIconOf("https://example.com/x.png")).toBeNull();
    expect(pageIconOf("constructor")).toBeNull();
  });
  it("puts a Stat's icon before its label and a Section's before its title; an unknown one draws nothing", () => {
    const out = html({ tree: tree([node("Section", { title: lit("Members"), icon: lit("users") }, [text("x")]), node("Stat", { label: lit("Coins"), value: lit(5), icon: lit("coins") }), node("Stat", { label: lit("Odd"), value: lit(1), icon: lit("nope") })]) });
    expect(out).toMatch(/<h3 class="dash-card-title has-icon"><svg[^>]*dash-icon/);
    expect(out).toMatch(/dash-stat-top has-icon"><svg[^>]*dash-icon[\s\S]*?>Coins</);
    expect(out).toMatch(/dash-stat-top"><div[^>]*dash-stat-label[^>]*>Odd</);
  });
});

describe("units, unless, and rows as cards (round 2)", () => {
  it("writes a Stat's unit after its number, and none after nothing", () => {
    expect(html({ tree: tree([node("Stat", { label: lit("Bank"), value: lit(2500), format: lit("number"), unit: lit("coins") })]) })).toMatch(/<span class="dash-stat-num">2,500<\/span> <span class="dash-stat-unit">coins<\/span>/);
    expect(html({ tree: tree([node("Stat", { label: lit("Bank"), value: data(0, "x"), unit: lit("coins") })]), data: { 0: ready({}) } })).not.toContain("coins");
  });
  it("hides a part while its unless is something, and while it loads", () => {
    const part = text("Enter", { unless: data(0, "entered") });
    expect(html({ tree: tree([part]), data: { 0: ready({ entered: true }) } })).not.toContain("Enter");
    expect(html({ tree: tree([part]), data: { 0: ready({ entered: false }) } })).toContain("Enter");
    expect(html({ tree: tree([part]) })).not.toContain("Enter");
  });
  it("draws a List with columns as cards with no card around them, and a List alone in a Section with columns the same", () => {
    const list = (p: Record<string, unknown> = {}) => node("List", { of: data(0), ...p }, undefined, { row: node("Section", { title: row("name") }, [node("Text", {}, [row("price")])]) });
    const rows = { 0: ready([{ name: "Sword", price: 5 }, { name: "Shield", price: 3 }]) };
    const cards = html({ tree: tree([list({ columns: lit(3) })], 1), data: rows });
    expect(cards).toContain("dash-list dash-cards dash-cards-3");
    expect(cards).not.toContain('class="dash-card"');
    const inSection = html({ tree: tree([node("Section", { columns: lit(2) }, [list()])], 1), data: rows });
    expect(inSection).toContain("dash-cards dash-cards-2");
    expect(inSection).not.toContain("dash-cols");
  });
  it("ends a titled row that opens a window on its chevron, unless it shows a Button", () => {
    const page = (kids: PageNode[]) => tree([node("List", { of: data(0), opens: lit("w") }, undefined, { row: node("Section", { title: row("name") }, kids) }), node("Window", { id: lit("w"), title: lit("W") }, undefined, { row: text("hi") })], 1);
    expect(html({ tree: page([text("x")]), data: { 0: ready([{ name: "A" }]) } })).toContain("dash-msg-go");
    expect(html({ tree: page([node("Button", { action: lit("m"), label: lit("Go") })]), data: { 0: ready([{ name: "A" }]) } })).not.toContain("dash-msg-go");
  });
});

describe("messages (spec 6)", () => {
  it("reads a value as Discord would send it, and nothing from what can't be sent", () => {
    expect(messageShape("hi")).toEqual({ kind: "content", content: "hi", embeds: [], rows: [] });
    expect(messageShape({ layout: [{ type: "text", content: "x" }] })?.kind).toBe("layout");
    for (const nothing of ["", "  ", null, undefined, 5, [], {}, { content: "" }, { layout: [] }]) expect(messageShape(nothing)).toBeNull();
  });
  it("draws the bot's name, the APP tag and today's time over the words", () => {
    const out = message("hello");
    expect(out).toContain('aria-label="Message from mochi"');
    expect(out).toContain("<bdi>mochi</bdi>");
    expect(out).toContain(">APP<");
    expect(out).toMatch(/class="dash-dcm-time"[^>]*>Today at /);
    expect(out).toContain("dash-card dash-dcm-card");
  });
  it("names mentions from the server, not the bot: people, roles in their colour, channels, No Access and unknown ones", () => {
    const out = message(`<@${ID.mika}> <@${ID.gone}> <@&${ID.mods}> <@&${ID.oldRole}> <#${ID.general}> <#${ID.staff}> @everyone`);
    expect(out).toContain("@<bdi>Mika</bdi>");
    expect(out).toContain("@<bdi>unknown-user</bdi>");
    expect(out).toMatch(/dash-dcm-mention is-role" style="--role:#57f287">@<bdi>Moderators/);
    expect(out).toContain("@<bdi>deleted-role</bdi>");
    expect(out).toContain("<bdi>general</bdi>");
    expect(out).toContain(">No Access<");
    expect(out).toContain(">@everyone<");
  });
  it("draws an embed: its bar's colour, author, title, words, fields two to a row beside its thumbnail, picture, footer and time", () => {
    const out = message({ embeds: [{ color: 0xff0000, author: { name: "Goblins" }, title: "Guide", url: "https://x.example", description: "**Hi**",
      fields: [{ name: "A", value: "1", inline: true }, { name: "B", value: "2", inline: true }, { name: "C", value: "3", inline: true }, { name: "D", value: "4", inline: true }, { name: "E", value: "5" }],
      thumbnail: { url: "attachment://logo.png" }, image: { url: "https://cdn.discordapp.com/attachments/1/2/map.png" }, footer: { text: "Dice" }, timestamp: new Date().toISOString() }] });
    expect(out).toContain("--bar:#ff0000");
    expect(out).toContain(">Goblins<");
    // Its address is its tip (the app's, on hover), never an href or the browser's title.
    expect(out).toMatch(/dash-dcm-embed-title is-link" data-state="closed" data-slot="tooltip-trigger">Guide</);
    expect(out).not.toContain('title="https://x.example"');
    expect(out).toContain('<strong class="dash-dcm-b">Hi</strong>');
    expect(out.match(/dash-dcm-field is-6/g)).toHaveLength(4);
    expect(out.match(/dash-dcm-field is-12/g)).toHaveLength(1);
    expect(out).toContain('role="img" aria-label="Image"');
    expect(out).toContain('src="/api/pages/img?u=https%3A%2F%2Fcdn.discordapp.com%2Fattachments%2F1%2F2%2Fmap.png"');
    expect(out).toMatch(/Dice<span aria-hidden="true" class="dash-dcm-embed-dot">•<\/span>Today at/);
  });
  it("lays fields out as Discord does: two beside a thumbnail, inline ones three at most, the others their own row", () => {
    const f = (inline: boolean) => ({ inline });
    expect(fieldSpans([f(true), f(true), f(true), f(true)], false)).toEqual([4, 4, 4, 12]);
    expect(fieldSpans([f(true), f(true), f(true)], true)).toEqual([6, 6, 12]);
    expect(fieldSpans([f(true), f(false), f(true), f(true)], false)).toEqual([12, 12, 6, 6]);
  });
  it("draws rows of buttons in every style and selects, inert, and never a link", () => {
    const out = message({ content: "x", components: [
      { type: "row", components: [{ type: "button", label: "A", style: "primary", emoji: "🎫" }, { type: "button", label: "B", style: "secondary" }, { type: "button", label: "C", style: "success" }, { type: "button", label: "D", style: "danger", disabled: true }, { type: "button", label: "E", url: "https://x.example" }] },
      { type: "row", components: [{ type: "userSelect", customId: "u" }] },
      { type: "row", components: [{ type: "select", customId: "cat", disabled: true, options: [{ label: "Support", value: "s", emoji: "📁", default: true }, { label: "Other", value: "o" }] }] },
      { type: "row", components: [{ type: "button", dm: true }] },
    ] });
    for (const style of ["is-primary", "is-secondary", "is-success", "is-danger is-off", "is-link"]) expect(out).toContain(`dash-dcm-btn ${style}`);
    expect(out).toContain(">Make a selection<");
    expect(out).toContain("dash-dcm-select is-off");
    expect(out).toContain(">📁<");
    expect(out).toContain(">Support<");
    expect(out).toContain(">Chat in DMs<");
    expect(out).not.toContain("href");
    expect(out).not.toContain("<button");
  });
  it("draws a layout: a container with its accent, a section with its thumbnail, text, a separator, a gallery, a file and a row", () => {
    const out = message({ layout: [{ type: "container", accentColor: 0xeb459e, spoiler: false, components: [
      { type: "section", text: ["## Help", "Ask us."], accessory: { type: "thumbnail", url: "attachment://s.png" } },
      { type: "separator" },
      { type: "gallery", items: [{ url: "attachment://1.png" }, { url: "attachment://2.png" }, { url: "attachment://3.png", spoiler: true }] },
      { type: "file", url: "attachment://rules%20v2.pdf" },
      { type: "container", components: [] },
      { type: "row", components: [{ type: "button", label: "Open" }] },
    ] }] });
    expect(out).toContain("dash-dcm-box has-accent");
    expect(out).toContain("--bar:#eb459e");
    expect(out).toContain('<h2 class="dash-dcm-h dash-dcm-h2">Help</h2>');
    expect(out).toContain('role="separator"');
    expect(out).toContain("dash-dcm-gallery is-three");
    expect(out.match(/aria-label="Spoiler"/g)).toHaveLength(1);
    expect(out).toContain("<bdi>rules v2.pdf</bdi>");
    expect(out.match(/dash-dcm-box/g)).toHaveLength(1);
  });
  it("hides a spoiler container under its cover until pressed", () => {
    const out = message({ layout: [{ type: "container", spoiler: true, components: [{ type: "text", content: "secret" }] }] });
    expect(out).toMatch(/role="button" tabindex="0" aria-label="Spoiler" class="dash-dcm-cover/);
    expect(out).toMatch(/aria-hidden="true" inert="" class="dash-dcm-cover-in"/);
  });
  it("shows nothing but its empty words for a value that isn't a message", () => {
    expect(message(null)).toContain("Nothing here yet.");
  });
  it("gives a Message in a List's row the names of the list's answer", () => {
    const out = html({ tree: tree([node("List", { of: data(0, "rows") }, undefined, { row: node("Message", { of: row("m") }) })], 1), data: { 0: named({ rows: [{ m: `hi <@${ID.mika}>` }] }, MENTIONS) } });
    expect(out).toContain("@<bdi>Mika</bdi>");
  });
  it("merges names from several answers, the later over the earlier", () => {
    expect(mergeMentions({ users: { a: "A" } }, { users: { b: "B" }, channels: { c: null } })).toEqual({ users: { a: "A", b: "B" }, roles: undefined, channels: { c: null } });
  });
});

describe("markdown drawn (spec 6)", () => {
  it("draws headings, small words, quotes, code and lists as their own elements", () => {
    const out = md("# Big\n-# small\n> quoted\n```js\nx = 1\n```\n- one\n- two\n\n3. three");
    expect(out).toContain('<h1 class="dash-dcm-h dash-dcm-h1">Big</h1>');
    expect(out).toContain('<small class="dash-dcm-sub">small</small>');
    expect(out).toContain("<blockquote>");
    expect(out).toContain('<pre class="dash-dcm-pre"><code>x = 1</code></pre>');
    expect(out).toContain('<ul class="dash-dcm-list"><li>');
    expect(out).toContain('<ol class="dash-dcm-list" start="3"');
  });
  it("draws a link as coloured words with its address as a tip, never an href", () => {
    // The tip is the app's, mounted on the first hover (LazyTip): nothing of the address is in the page until then.
    const out = md("[rules](https://x.example/r) and https://y.example");
    expect(out).toContain('<span class="dash-dcm-link">rules</span>');
    expect(out).toContain('<span class="dash-dcm-link">https://y.example</span>');
    expect(out).not.toContain("https://x.example/r");
    expect(out).not.toContain("title=");
    expect(out).not.toContain("href");
  });
  it("hides a spoiler's words behind a button a screen reader calls Spoiler", () => {
    expect(md("||secret||")).toMatch(/role="button" tabindex="0" aria-label="Spoiler"[^>]*><span aria-hidden="true" class="dash-dcm-spoiler-in">secret/);
  });
  it("keeps HTML in a message as words", () => {
    const out = md("<img src=x onerror=alert(1)> <b>hi</b>");
    expect(out).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(out).not.toContain("<img");
  });
  it("draws emoji a little larger, and a message of only emoji large", () => {
    expect(md("hi 🎲")).toContain('<span class="dash-dcm-uemoji">🎲</span>');
    expect(md("© ™")).not.toContain("dash-dcm-uemoji");
    expect(isOnlyEmoji(parseMarkdown("🎲 🎉🏳️‍🌈"))).toBe(true);
    expect(isOnlyEmoji(parseMarkdown("🎲 hi"))).toBe(false);
    expect(md("🎲🎉")).toContain("is-jumbo");
  });
  it("writes times as Discord does, in the viewer's language", () => {
    const at = new Date(2026, 10, 11, 15, 4, 5).getTime();
    expect(discordTimestamp(at, "t", "en-US")).toBe("3:04 PM");
    expect(discordTimestamp(at, "T", "en-US")).toBe("3:04:05 PM");
    expect(discordTimestamp(at, "d", "en-US")).toBe("11/11/2026");
    expect(discordTimestamp(at, "D", "en-US")).toBe("November 11, 2026");
    expect(discordTimestamp(at, "f", "en-US")).toBe("November 11, 2026 3:04 PM");
    expect(discordTimestamp(at, "F", "en-US")).toBe("Wednesday, November 11, 2026 3:04 PM");
    expect(discordTimestamp(at, "t", "fr")).toBe("15:04");
    expect(relativeTime(at + 2 * 3600_000, at, "en")).toBe("in 2 hours");
    expect(relativeTime(at - 3 * 86400_000, at, "en")).toBe("3 days ago");
    expect(relativeTime(at - 400 * 86400_000, at, "en")).toBe("1 year ago");
    const t = (source: string, values?: Record<string, string | number>) => source.replace("{value1}", String(values?.value1));
    expect(chatTime(at, at + 60_000, "en-US", t)).toBe("Today at 3:04 PM");
    expect(chatTime(at, at + 86400_000, "en-US", t)).toBe("Yesterday at 3:04 PM");
  });
  it("draws a time as a chip with its whole date in a time element", () => {
    expect(md("<t:1700000000:R>")).toMatch(/<time[^>]*class="dash-dcm-stamp-chip"[^>]*="2023-11-14T22:13:20.000Z"/);
  });
});

describe("the kit 3 mock pages", () => {
  it("are kit 3 trees whose messages all read as messages", () => {
    expect(KIT3_TREES.map(t => t.kit)).toEqual([3, 3]);
    const { value } = kit3Data("kit3_messages", "owner") as { value: Record<string, unknown> };
    for (const key of ["welcome", "guide", "panel", "levelUp", "cheer"]) expect(messageShape(value[key])).not.toBeNull();
  });
  it("send a member No Access for a channel only staff see", () => {
    expect(kit3Data("kit3_messages", "member").mentions?.channels?.["666666666666666666"]).toBeNull();
    expect(kit3Data("kit3_messages", "owner").mentions?.channels?.["666666666666666666"]).toBe("staff-room");
  });
});

describe("round 1: limits, safety, spoilers, times", () => {
  it("cuts a message to what Discord lets one hold: its words, its embeds' words in all, each part, a layout", () => {
    const shape = messageShape({ content: "w".repeat(5000), embeds: [{ title: "t".repeat(400), description: "d".repeat(5000), fields: Array.from({ length: 40 }, () => ({ name: "n".repeat(300), value: "v".repeat(2000) })) }] });
    if (shape?.kind !== "content") throw new Error("not a content message");
    expect(shape.content).toHaveLength(2000);
    expect(shape.content.endsWith("…")).toBe(true);
    const [embed] = shape.embeds as Array<{ title: string; description: string; fields: Array<{ name?: string; value?: string }> }>;
    expect(embed!.title).toHaveLength(256);
    expect(embed!.description).toHaveLength(4096);
    expect(embed!.fields).toHaveLength(25);
    const drawn = embed!.title.length + embed!.description.length + embed!.fields.reduce((sum, field) => sum + (field.name?.length ?? 0) + (field.value?.length ?? 0), 0);
    expect(drawn).toBeLessThanOrEqual(6000);
    const layout = messageShape({ layout: Array.from({ length: 30 }, () => ({ type: "container", components: Array.from({ length: 30 }, () => ({ type: "text", content: "x".repeat(400) })) })) });
    if (layout?.kind !== "layout") throw new Error("not a layout");
    const count = (parts: Array<Record<string, unknown>>): number => parts.reduce((sum, part) => sum + 1 + (Array.isArray(part.components) ? count(part.components as Array<Record<string, unknown>>) : 0), 0);
    expect(count(layout.layout as Array<Record<string, unknown>>)).toBeLessThanOrEqual(40);
    const words = (parts: Array<Record<string, unknown>>): number => parts.reduce((sum, part) => sum + (typeof part.content === "string" ? part.content.length : 0) + (Array.isArray(part.components) ? words(part.components as Array<Record<string, unknown>>) : 0), 0);
    expect(words(layout.layout as Array<Record<string, unknown>>)).toBeLessThanOrEqual(4000);
  });
  it("draws a huge message fast", () => {
    const started = performance.now();
    message({ embeds: Array.from({ length: 50 }, () => ({ title: "`".repeat(6000), description: `# a${" ".repeat(6000)}x`, fields: Array.from({ length: 50 }, () => ({ name: "[".repeat(3000) + "]".repeat(3000), value: "`".repeat(6000) })) })) });
    expect(performance.now() - started).toBeLessThan(1500);
  });
  it("never throws on a bot's odd values: a bad escape in a file's name, names that aren't words, any shape", () => {
    expect(message({ layout: [{ type: "file", url: "attachment://%E0%A4%A" }] })).toContain("<bdi>%E0%A4%A</bdi>");
    expect(message(`<@${ID.mika}> <@&${ID.mods}>`, { users: { [ID.mika]: 5 as unknown as string }, roles: { [ID.mods]: { name: null as unknown as string, color: 1 } } })).toContain("@<bdi>deleted-role</bdi>");
    for (const odd of [{ embeds: [null, 5, { fields: [null, { name: 5 }] }] }, { layout: [{ type: "section", text: [null, 5] }, { type: "gallery", items: "x" }] }, { components: [{ type: "row", components: [{ type: "button", emoji: 5 }] }] }]) {
      expect(() => message(odd)).not.toThrow();
    }
  });
  it("hides a <Text spoiler> until pressed, with quote and without, in a row too", () => {
    const out = html({ tree: tree([text("the dragon did it", { spoiler: lit(true) }), text("so did the king", { spoiler: lit(true), quote: lit(true) })]) });
    expect(out.match(/role="button" tabindex="0" aria-label="Spoiler"/g)).toHaveLength(2);
    expect(out).toMatch(/<span aria-hidden="true" class="dash-dcm-spoiler-in"><span>the dragon did it<\/span><\/span>/);
    const listed = html({ tree: tree([node("List", { of: data(0) }, undefined, { row: node("Section", {}, [node("Person", { name: row("name") }), node("Text", { quote: lit(true), spoiler: lit(true) }, [row("text")])]) })], 1), data: { 0: ready([{ name: "noor", text: "secret" }]) } });
    expect(listed).toMatch(/aria-label="Spoiler"[^>]*><span aria-hidden="true" class="dash-dcm-spoiler-in">secret/);
  });
  it("says a Message's time as Discord does, from `time`, and now without it", () => {
    const later = Date.now() + 26 * 3600_000;
    const out = html({ tree: tree([node("Message", { of: data(0, "m"), time: data(0, "at") })], 1), data: { 0: ready({ m: "hi", at: new Date(later).toISOString() }) } });
    expect(out).toMatch(/class="dash-dcm-time"[^>]*>(Tomorrow at|\d\d\/\d\d\/\d{4}) /);
    expect(out).toContain(new Date(later).toISOString());
    expect(html({ tree: tree([node("Message", { of: data(0, "m"), time: data(0, "at") })], 1), data: { 0: ready({ m: "hi", at: "not a time" }) } })).toMatch(/>Today at /);
  });
  it("writes a 24-hour clock with two digits, as Discord's French and Japanese do", () => {
    const night = new Date(2026, 10, 11, 0, 9).getTime();
    expect(discordTimestamp(night, "t", "fr")).toBe("00:09");
    expect(discordTimestamp(night, "t", "ja")).toBe("00:09");
    expect(discordTimestamp(night, "t", "en-US")).toBe("12:09 AM");
  });
  it("hangs a list line's next lines under its words", () => {
    expect(html({ tree: tree([text("1. Be kind.")]) })).toMatch(/class="[^"]*dash-hang" style="--hang:[\d.]+em"/);
    expect(html({ tree: tree([text("Be kind.")]) })).not.toContain("dash-hang");
  });
  it("names a date axis a week apart, counting back from the last day", () => {
    expect(dateTicks(30, 31, 42, 900, true)).toEqual([1, 8, 15, 22, 29]);
    expect(dateTicks(5, 100, 42, 500, true)).toEqual([0, 1, 2, 3, 4]);
    const sparse = dateTicks(30, 9, 42, 260, true);
    expect(sparse.at(-1)).toBe(29);
    for (let i = 1; i < sparse.length; i++) expect((sparse[i]! - sparse[i - 1]!) * 9).toBeGreaterThanOrEqual(63);
  });
  it("starts a line's side near its values when they all sit high, and bars on 0", () => {
    expect(axisRange("line", [1100, 1222], true)).toEqual({ base: 1100, step: 50 });
    expect(axisRange("bar", [1100, 1222], true).base).toBe(0);
    expect(axisRange("line", [10, 100], true).base).toBe(0);
  });
});

describe("round 2: a page's messages, avatars, times", () => {
  /** A message as full as Discord lets one be: words, embeds with fields, a row of buttons. */
  const full = (i: number) => ({
    content: `**${i}** ${"word ".repeat(380)}`,
    embeds: Array.from({ length: 10 }, (_, e) => ({ title: `Embed ${e}`, description: "line\n".repeat(200), fields: Array.from({ length: 25 }, (_, f) => ({ name: `f${f}`, value: "`v` ".repeat(40), inline: true })) })),
    components: [{ type: "row", components: Array.from({ length: 5 }, (_, b) => ({ type: "button", label: `B${b}` })) }],
  });
  it("draws a 200-row List of full Messages fast: the first 40 messages in full, the rest folded until asked", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: i, m: full(i) }));
    const started = performance.now();
    const out = html({ tree: tree([node("List", { of: data(0), limit: lit(200) }, undefined, { row: node("Message", { of: row("m") }) })], 1), data: { 0: ready(rows) } });
    expect(performance.now() - started).toBeLessThan(4000);
    expect(out.match(/class="dash-dcm-folded"/g)).toHaveLength(160);
    expect(out.match(/>Show message</g)).toHaveLength(160);
    expect(out).toContain(">39</strong>");
    expect(out).not.toContain(">40</strong>");
  });
  it("counts the page's messages in order: one above a List takes a place before its rows", () => {
    const out = html({ tree: tree([node("Message", { of: data(1, "m") }), node("List", { of: data(0) }, undefined, { row: node("Message", { of: row("m") }) })], 2),
      data: { 0: ready(Array.from({ length: 45 }, (_, i) => ({ m: `row ${i}` }))), 1: ready({ m: "on top" }) } });
    expect(out).toContain("on top");
    expect(out.match(/class="dash-dcm-folded"/g)).toHaveLength(6);
  });
  /** How many of a page's Messages are drawn whole and how many folded. */
  const counted = (out: string) => {
    const folded = out.match(/class="dash-dcm-folded"/g)?.length ?? 0;
    return { folded, whole: (out.match(/class="dash-dcm"/g)?.length ?? 0) - folded };
  };
  it("counts the budget across the page: 40 Lists sharing one answer draw 40 messages in full, not 40 each (security review b3, finding 2)", () => {
    // Each its own node, as a tree read from JSON has them.
    const list = () => node("List", { of: data(0), limit: lit(8) }, undefined, { row: node("Message", { of: row("m") }) });
    const out = html({ tree: tree(Array.from({ length: 40 }, list), 1), data: { 0: ready(Array.from({ length: 8 }, (_, i) => ({ m: `msg ${i}` }))) } });
    expect(counted(out)).toEqual({ whole: 40, folded: 280 });
    // With no limit a list may draw 50 rows, and they are counted: the first list's 8 are whole, the rest folded.
    const unlimited = () => node("List", { of: data(0) }, undefined, { row: node("Message", { of: row("m") }) });
    expect(counted(html({ tree: tree([unlimited(), unlimited()], 1), data: { 0: ready(Array.from({ length: 8 }, (_, i) => ({ m: `msg ${i}` }))) } })))
      .toEqual({ whole: 8, folded: 8 });
  });
  it("counts a List's rows before the Messages after it: a 200-row List then 39 Messages draws 40 in full", () => {
    const after = Array.from({ length: 39 }, (_, i) => node("Message", { of: data(1, `m${i}`) }));
    const rows = (n: number) => ready(Array.from({ length: n }, (_, i) => ({ m: `msg ${i}` })));
    const values = ready(Object.fromEntries(after.map((_, i) => [`m${i}`, `msg ${1000 + i}`])));
    const long = node("List", { of: data(0), limit: lit(200) }, undefined, { row: node("Message", { of: row("m") }) });
    expect(counted(html({ tree: tree([long, ...after], 2), data: { 0: rows(200), 1: values } }))).toEqual({ whole: 40, folded: 199 });
    // A List of at most 10 rows keeps 10 places: 30 of the Messages after it are whole.
    const short = node("List", { of: data(0), limit: lit(10) }, undefined, { row: node("Message", { of: row("m") }) });
    const out = html({ tree: tree([short, ...after], 2), data: { 0: rows(10), 1: values } });
    expect(counted(out)).toEqual({ whole: 40, folded: 9 });
    expect(out).toContain('dash-dcm-folded-words">msg 1030<');
    expect(out).not.toContain('dash-dcm-folded-words">msg 1029<');
  });
  it("draws a fold whose title comes from data and turns empty and back: a fold with words, a plain Section without", () => {
    // Its part shows by data 1, so what the page asks for says whether the fold's inside was read.
    const fold = node("Section", { title: data(0, "title"), fold: lit(true) }, [text("the answer inside", { when: data(1, "on") })]);
    const draw = (title: string) => {
      const asked: number[][] = [];
      const out = renderToStaticMarkup(<PageView host={testHost({ tree: tree([fold]), data: { 0: ready({ title }), 1: ready({ on: true }) }, asked })} />);
      return { out, read: asked.some(indexes => indexes.includes(1)) };
    };
    for (const title of ["Can I trade?", "", "Can I trade?", ""]) {
      const { out, read } = draw(title);
      if (title) {
        expect(out).toContain('class="dash-fold-title">Can I trade?<');
        expect(out).not.toContain("the answer inside");
        expect(read).toBe(false);
      } else {
        expect(out).not.toContain("dash-fold");
        expect(out).toContain("the answer inside");
        expect(read).toBe(true);
      }
    }
  });
  it("gives a person with no picture Discord's default avatar, picked Discord's way from an id, else from the name", () => {
    expect(defaultAvatarIndex("anyone", "218340561972840448")).toBe(Number((218340561972840448n >> 22n) % 6n));
    expect(defaultAvatarIndex("noor")).toBe(defaultAvatarIndex("noor"));
    for (const name of ["a", "noor", "Mika", "日本", ""]) expect(defaultAvatarIndex(name)).toBeGreaterThanOrEqual(0);
    for (const name of ["a", "noor", "Mika", "日本", ""]) expect(defaultAvatarIndex(name)).toBeLessThan(6);
    const out = html({ tree: tree([node("Person", { name: lit("noor"), avatar: lit("https://evil.example/a.png") })]) });
    expect(out).toContain("dash-avatar is-waiting");
    expect(out).not.toContain("evil.example");
    expect(out).not.toMatch(/dash-avatar[^>]*>N</);
  });
  it("says a person's time with the Message head's own words, in every language", () => {
    const at = new Date();
    at.setHours(21, 32, 0, 0);
    const t = testHost({ tree: tree([]) }).t;
    expect(chatTime(at.getTime(), Date.now(), "en-US", t)).toMatch(/^Today at 9:32\sPM$/);
    for (const locale of ["fr", "ja", "de"]) expect(chatTime(at.getTime(), Date.now(), locale, t)).toBe("Today at 21:32");
    const out = html({ tree: tree([node("Person", { name: lit("mika"), time: lit(at.getTime()) })]) });
    expect(out).toContain(`>${chatTime(at.getTime(), Date.now(), "en", testHost({ tree: tree([]) }).t)}</time>`);
  });
});
