import { describe, expect, it } from "vitest";
import { LEADERBOARD_TREE, TICKETS_TREE } from "@/api/mock/pages-trees";
import type { PageNode } from "@shared/pages";
import { axisStep } from "./chart";
import { missingFields } from "./render";
import { bidiParts, html, lit, ready, testHost, treeOf } from "./test-host";

const row = (...path: Array<string | number>) => ({ row: path });
const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const node = (t: PageNode["t"], p: PageNode["p"] = {}, c?: PageNode["c"], extra: Partial<PageNode> = {}): PageNode => ({ t, p, ...(c ? { c } : {}), ...extra });
const one = (n: PageNode, state?: Parameters<typeof html>[0]["data"], more: Partial<Parameters<typeof html>[0]> = {}) =>
  html({ tree: treeOf([n], [{ name: "d", args: {} }]), data: state, ...more });

describe("the two example pages", () => {
  const week = ready({ players: 5, total: 1234, days: [{ day: "Mon", points: 10 }, { day: "Tue", points: 30 }] });
  const top = ready([{ user_id: "@mika", points: 148 }, { user_id: "@<b>sneaky</b>", points: 64 }]);

  it("renders the leaderboard: stats, numbered table, chart, and the first tab only", () => {
    const out = html({ tree: LEADERBOARD_TREE, data: { 0: week, 1: top }, config: { weekStart: "mon" } });
    expect(out).toContain("Leaderboard");
    expect(out).toContain("This week");
    expect(out).toContain("Players");
    expect(out).toContain(">1,234<");
    expect(out).toContain(">mon<"); // Stat hint = config.weekStart
    expect(out).toContain("Player");
    expect(out).toContain(">@mika<");
    expect(out).toContain(">148<");
    expect(out).toContain('role="img"'); // the chart
    expect(out).toContain('aria-label="Points per day"');
    // The Manage tab (Button and Settings) is not mounted until it opens.
    expect(out).not.toContain("Reset this week");
    expect(out).not.toContain("settings form");
  });

  it("shows bot text as text: HTML in a result is escaped, never parsed", () => {
    const out = html({ tree: LEADERBOARD_TREE, data: { 0: week, 1: top } });
    expect(out).toContain("&lt;b&gt;sneaky&lt;/b&gt;");
    expect(out).not.toContain("<b>sneaky");
  });

  it("renders the tickets: stat tiles, a card per ticket, its Form, and Settings", () => {
    const tickets = ready([{ id: "t-1", title: "Role <i>missing</i>", user_id: "@ada", opened_at: Date.now() - 3 * 3600_000 }]);
    const out = html({ tree: TICKETS_TREE, data: { 0: ready({ open: 3, closedToday: 4, medianCloseMs: 47 * 60_000 }), 1: tickets } });
    expect(out).toContain("Open tickets");
    expect(out).toContain("Median time to close");
    expect(out).toContain(">47m<");
    expect(out).toContain("Role &lt;i&gt;missing&lt;/i&gt;");
    // Who opened it and when are one line, each value in a box of its own direction.
    expect(out).toContain("<span>by </span><bdi>@ada</bdi><span> · </span><bdi>3 hours ago</bdi></p>");
    expect(out).toContain("Reason");
    expect(out).toContain(">Close ticket<");
    expect(out).toContain('data-settings="all"');
  });

  it("shows each component's skeleton while its own data is loading", () => {
    const out = html({ tree: TICKETS_TREE, data: { 0: ready({ open: 1, closedToday: 0, medianCloseMs: 0 }) } });
    expect(out).toContain(">1<"); // the stats are in
    expect(out).toContain('aria-busy="true"'); // the list is still loading
    expect(out).not.toContain("No open tickets");
  });
});

describe("Text", () => {
  it("joins its children, formats values and keeps newlines (whitespace-pre-wrap)", () => {
    const out = html({ tree: treeOf([node("Text", { format: lit("number") }, [lit("n="), data(0, "n")])], [{ name: "d", args: {} }]), data: { 0: ready({ n: 1500 }) } });
    expect(out).toContain("<span>n=</span><bdi>1,500</bdi>");
    expect(out).toContain("whitespace-pre-wrap");
  });
  it("puts each value in a box of its own direction: a U+202E in one cannot reorder the words around it (spec 9.2)", () => {
    const out = one(node("Text", {}, [lit("Warned "), data(0, "who"), lit(" today")]), { 0: ready({ who: "\u202Eevil" }) });
    const line = /<p class="[^"]*">((?:(?!<\/p>).)*\u202Eevil(?:(?!<\/p>).)*)<\/p>/s.exec(out)![1]!;
    expect(bidiParts(line)).toEqual({ boxes: ["\u202Eevil"], outside: "Warned [bdi] today" });
  });
  it("draws a quote in a direction box of its own, its words whole (spec 9.2)", () => {
    const out = one(node("Text", { quote: lit(true) }, [data(0, "text")]), { 0: ready({ text: "free nitro" }) });
    expect(out).toContain('<blockquote dir="auto" class="dash-quote is-whole">free nitro</blockquote>');
  });
  it("renders HTML-looking literals and data as text", () => {
    const out = html({ tree: treeOf([node("Text", {}, [lit('<img src=x onerror="alert(1)">')])]) });
    expect(out).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(out).not.toContain("<img");
  });
  it("shows — for a field that isn't there", () => {
    const out = one(node("Stat", { label: lit("L"), value: data(0, "nope") }), { 0: ready({ other: 1 }) });
    expect(out).toContain(">—<");
  });
  it("ignores unknown tones and sizes instead of passing them through", () => {
    const out = html({ tree: treeOf([node("Text", { tone: lit("x-evil"), size: lit("huge") }, [lit("hi")])]) });
    expect(out).not.toContain("x-evil");
    expect(out).not.toContain("huge");
  });
});

describe("missing fields", () => {
  const host = testHost({ tree: treeOf([], [{ name: "top", args: {} }]), preview: true });
  it("names the data and row fields a node reads that aren't there (for the builder's notes)", () => {
    const n = node("Stat", { label: lit("L"), value: data(0, "rank"), hint: { config: "k" } });
    expect(missingFields(n, { data: [{ points: 1 }], config: {} }, host)).toEqual(['bot.data("top").rank']);
    expect(missingFields(node("Text", {}, [row("title")]), { row: {} }, host)).toEqual(["row.title"]);
    expect(missingFields(n, { data: [{ rank: 1 }], config: {} }, host)).toEqual([]);
  });
});

describe("Section and Stat", () => {
  it("lays out columns by the page's own width, never the window's", () => {
    const out = html({ tree: treeOf([node("Section", { title: lit("S"), description: lit("About"), columns: lit(3) }, [node("Text", {}, [lit("a")])])]) });
    expect(out).toContain("dash-cols dash-cols-3");
    expect(out).toContain("About");
    // No window breakpoints anywhere: they misfire in the chat's preview window.
    const whole = html({ tree: LEADERBOARD_TREE, data: { 0: ready({ players: 5, total: 9, days: [{ day: "Mon", points: 1 }] }), 1: ready([{ user_id: "@mika", points: 1 }]) } });
    for (const markup of [out, whole]) expect(markup).not.toMatch(/\b(sm|md|lg|xl|max-md):/);
  });
  it("puts Stats that follow each other in one row of tiles", () => {
    const stat = (label: string) => node("Stat", { label: lit(label), value: lit(1) });
    const four = html({ tree: treeOf([stat("a"), stat("b"), stat("c"), stat("d"), node("Text", {}, [lit("after")])]) });
    expect(four.match(/class="dash-stats/g)).toHaveLength(1);
    expect(four).toContain("dash-stats dash-stats-4");
    expect(html({ tree: treeOf([node("Section", { columns: lit(3) }, [stat("a"), stat("b"), stat("c")])]) })).toContain("dash-stats dash-stats-3");
  });
  it("keeps one or two tiles the width of three across, so they never stretch over half the page each", () => {
    const stat = (label: string) => node("Stat", { label: lit(label), value: lit(1) });
    expect(html({ tree: treeOf([stat("a"), stat("b")]) })).toContain('class="dash-stats dash-stats-few"');
    expect(html({ tree: treeOf([node("Section", { columns: lit(2) }, [stat("a"), stat("b")])]) })).toContain('class="dash-stats dash-stats-few"');
    // A section that asks for two across and has more than two tiles gets two across.
    expect(html({ tree: treeOf([node("Section", { columns: lit(2) }, [stat("a"), stat("b"), stat("c")])]) })).toContain('class="dash-stats"');
  });
  it("gives a tile's label and small line the app's own tip for when they are cut, never the browser's", () => {
    const out = one(node("Stat", { label: lit("Median time to close"), value: data(0, "n"), format: lit("number"), hint: lit("over the last seven days") }), { 0: ready({ n: 1234 }) });
    expect(out).not.toContain("title=");
    for (const [line, text] of [["label", "Median time to close"], ["hint", "over the last seven days"]]) {
      expect(out).toMatch(new RegExp(`<div (?=[^>]*data-slot="tooltip-trigger")[^>]*class="dash-stat-${line}"[^>]*>${text}</div>`));
    }
    // The number is never cut (it gets smaller to fit, then wraps), so it has no tip. A tile with no hint has one.
    expect(out).toMatch(/<div class="dash-stat-value"><span class="dash-stat-num">1,234<\/span><\/div>/);
    const two = one(node("Stat", { label: lit("Open"), value: lit(3) }));
    expect(two.match(/data-slot="tooltip-trigger"/g)).toHaveLength(1);
  });
  it("draws a titled section as one card, with a table or list flush inside it", () => {
    const out = html({ tree: treeOf([node("Section", { title: lit("Recent"), description: lit("Newest first") }, [
      node("List", { of: lit([{ x: "one" }]) }, undefined, { row: node("Text", {}, [row("x")]) }),
      node("Text", {}, [lit("after")]),
    ])]) });
    expect(out.match(/class="dash-card"/g)).toHaveLength(1);
    expect(out).toContain('<h3 class="dash-card-title">Recent</h3>');
    expect(out).toContain("Newest first");
    expect(out).toContain('<div class="dash-card-body"><p');
  });
  it("gives a table, list or chart its own card when it stands by itself", () => {
    const out = html({ tree: treeOf([node("List", { of: lit([{ x: "one" }]) }, undefined, { row: node("Text", {}, [row("x")]) })]) });
    expect(out).toContain('<div class="dash-card"><ul class="dash-list">');
  });
  it("formats a Stat's value and shows its hint", () => {
    const out = one(node("Stat", { label: lit("Rate"), value: data(0, "r"), format: lit("percent"), hint: lit("last week") }), { 0: ready({ r: 0.256 }) });
    expect(out).toContain(">25.6%<");
    expect(out).toContain("last week");
  });
});

describe("Table and List", () => {
  const columns = lit([{ key: "who.name", label: "Who", align: "end" }, { key: "n", label: "N", format: "number" }]);
  it("draws labelled cells, numbered, with dotted keys, the row's number and first column pinned", () => {
    const out = one(node("Table", { of: data(0), columns, numbered: lit(true) }), { 0: ready([{ who: { name: "Ann" }, n: 2000 }]) });
    expect(out).toContain('data-label="Who"');
    expect(out).toContain(">Ann<");
    expect(out).toContain(">2,000<");
    expect(out).toContain(">1<");
    expect(out).toContain('scope="col"');
    // The row's number is pinned with the first column, so it stays as the rest scrolls (design round 2).
    expect(out).toContain('<td role="cell" data-label="#" class="dash-rank dash-pin">1</td>');
    expect(out).toContain('<td role="cell" data-label="Who" class="dash-pin dash-pin-end dash-num">');
    // A table is a table at every width (the founder's call, 2026-11-11): on a phone it scrolls sideways, never folds.
    expect(out).toContain('class="dash-table"');
    const three = lit([{ key: "a", label: "A" }, { key: "b", label: "B" }, { key: "c", label: "C" }]);
    const wide = one(node("Table", { of: data(0), columns: three }), { 0: ready([{ a: 1 }]) });
    expect(wide).toContain('class="dash-table"');
    expect(wide).not.toContain("fold");
  });
  it("shows a — for a cell whose key isn't in the row", () => {
    const out = one(node("Table", { of: data(0), columns }), { 0: ready([{ n: 1 }]) });
    expect(out).toContain(">—<");
  });
  it("shows the empty text for [] and null, or ours by default", () => {
    expect(one(node("Table", { of: data(0), columns, empty: lit("No points yet") }), { 0: ready([]) })).toContain("No points yet");
    expect(one(node("List", { of: data(0) }, undefined, { row: node("Text", {}, [row("x")]) }), { 0: ready(null) })).toContain("Nothing here yet");
  });
  it("makes an empty text's first sentence its title and the rest a quieter note under it", () => {
    const empty = (words: string) => one(node("List", { of: data(0), empty: lit(words) }, undefined, { row: node("Text", {}, [row("x")]) }), { 0: ready([]) });
    expect(empty("Nothing needs a look. New flags show up here and in Discord."))
      .toContain('<p class="dash-empty-title">Nothing needs a look.</p><p class="dash-empty-note">New flags show up here and in Discord.</p>');
    // One sentence, ours too: the title alone.
    expect(empty("No appeals waiting.")).toMatch(/<p class="dash-empty-title">No appeals waiting\.<\/p><\/div>/);
    expect(one(node("Table", { of: data(0), columns }), { 0: ready([]) })).toMatch(/<p class="dash-empty-title">Nothing here yet\.<\/p><\/div>/);
    // Japanese ends a sentence with 。and no space; a line break ends one; "e.g. " ends none.
    expect(empty("まだ何もありません。新しいフラグはここに出ます。")).toContain('<p class="dash-empty-title">まだ何もありません。</p><p class="dash-empty-note">新しいフラグはここに出ます。</p>');
    expect(empty("Nothing yet\nAdd one in Discord.")).toContain('<p class="dash-empty-title">Nothing yet</p><p class="dash-empty-note">Add one in Discord.</p>');
    expect(empty("Try e.g. the shop.")).toMatch(/<p class="dash-empty-title">Try e\.g\. the shop\.<\/p><\/div>/);
    // In a row it stays one quiet line.
    const inRow = one(node("List", { of: data(0) }, undefined, { row: node("List", { of: row("items"), empty: lit("None yet. Soon.") }, undefined, { row: node("Text", {}, [row("x")]) }) }), { 0: ready([{ items: [] }]) });
    expect(inRow).toContain('<p class="dash-sub">None yet. Soon.</p>');
  });
  it("stops at limit, and at 200 whatever the limit", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ n: i }));
    const small = one(node("List", { of: data(0), limit: lit(2) }, undefined, { row: node("Text", {}, [row("n")]) }), { 0: ready(rows) });
    expect(small.match(/<li /g)).toHaveLength(2);
    const big = one(node("List", { of: data(0), limit: lit(5000) }, undefined, { row: node("Text", {}, [row("n")]) }), { 0: ready(rows) });
    expect(big.match(/<li /g)).toHaveLength(200);
    const dflt = one(node("List", { of: data(0) }, undefined, { row: node("Text", {}, [row("n")]) }), { 0: ready(rows) });
    expect(dflt.match(/<li /g)).toHaveLength(50);
  });
  it("loads as rows in the shape of its own: as many as its limit up to five, a shape at the right for each number column", () => {
    const loading = (p: PageNode["p"]) => one(node("Table", { of: data(0), columns, ...p }));
    const few = loading({ limit: lit(3), numbered: lit(true) });
    expect(few).toContain('aria-busy="true"');
    expect(few.match(/class="dash-skel-row"/g)).toHaveLength(3);
    expect(few.match(/class="dash-skel-line"/g)).toHaveLength(3);
    // The heading strip and each row: the row's number, and one shape at the right ("Who" is the one end column).
    expect(few.match(/dash-skel dash-skel-rank/g)).toHaveLength(4);
    expect(few.match(/class="dash-skel-end"/g)).toHaveLength(4);
    expect(few).not.toContain("is-fold");
    expect(loading({}).match(/class="dash-skel-row"/g)).toHaveLength(5);
    // A wider one loads the same way: a table is one line a row at every width.
    const three = lit([{ key: "a", label: "A" }, { key: "b", label: "B" }, { key: "c", label: "C" }]);
    const wide = one(node("Table", { of: data(0), columns: three, limit: lit(2) }));
    expect(wide).toContain('class="dash-table-loading"');
    expect(wide).not.toContain("dash-skel-cell");
  });
  it("loads a tile with a small line under its number at its full height", () => {
    const shapes = (p: PageNode["p"]) => one(node("Stat", { label: lit("L"), value: data(0, "x"), ...p })).match(/class="dash-skel"/g);
    expect(shapes({})).toHaveLength(2);
    expect(shapes({ hint: lit("this week") })).toHaveLength(3);
    expect(shapes({ hint: data(0, "h") })).toHaveLength(3);
  });
  it("adds one actions column from the row template", () => {
    const out = one(node("Table", { of: data(0), columns }, undefined, { row: node("Button", { action: lit("close"), label: lit("Close"), args: { args: { id: row("n") } } }) }), { 0: ready([{ n: 1 }]) });
    expect(out).toContain("Actions");
    expect(out).toContain(">Close<");
  });
});

describe("Chart", () => {
  const rows = ready([{ d: "Mon", a: 1, b: 4 }, { d: "Tue", a: 3, b: 2 }]);
  it("draws one bar per value and a legend for several series", () => {
    const out = one(node("Chart", { of: data(0), kind: lit("bar"), x: lit("d"), y: lit(["a", "b"]), label: lit("Both") }), { 0: rows });
    expect(out.match(/<path data-series/g)).toHaveLength(4);
    expect(out).toContain('aria-label="Both"');
    expect(out).toContain("dash-chart-legend");
  });
  it("steps the side of a chart in round numbers that reach past the largest value", () => {
    expect([96, 3, 0, 1234].map(max => axisStep(max, true))).toEqual([40, 1, 1, 500]);
    expect(axisStep(0.25)).toBeCloseTo(0.1);
  });
  it("draws a line per series and uses at most 4 series", () => {
    const out = one(node("Chart", { of: data(0), kind: lit("line"), x: lit("d"), y: lit(["a", "b", "a", "b", "a"]) }), { 0: rows });
    expect(out.match(/<polyline /g)).toHaveLength(4);
  });
  it("shows the empty text with no points", () => {
    expect(one(node("Chart", { of: data(0), kind: lit("line"), x: lit("d"), y: lit("a"), empty: lit("No data") }), { 0: ready([]) })).toContain("No data");
    expect(one(node("Chart", { of: data(0), kind: lit("line"), x: lit("d"), y: lit("a") }), { 0: ready(null) })).toContain("Nothing here yet");
  });
  it("keeps its card and its heading with points, with none, while it loads and when it fails", () => {
    const chart = node("Chart", { of: data(0), kind: lit("bar"), x: lit("d"), y: lit("a"), label: lit("Per day") });
    const failed = { status: "error" as const, error: { status: 500, code: "handler_error", message: "boom" } };
    for (const state of [{ 0: rows }, { 0: ready([]) }, undefined, { 0: failed }]) {
      const out = one(chart, state);
      expect(out.match(/class="dash-card"/g)).toHaveLength(1);
      expect(out).toContain('<h3 class="dash-card-title">Per day</h3>');
    }
    // With no points and when it fails, what stands in is as tall as the chart.
    expect(one(chart, { 0: ready([]) })).toContain('class="dash-empty is-chart"');
    expect(one(chart, { 0: failed })).toContain('class="dash-empty is-error is-chart"');
  });
  it("makes room at the side for its longest number", () => {
    const big = ready([{ d: "Mon", a: 1200, b: 4 }, { d: "Tue", a: 900, b: 2 }]);
    const wide = one(node("Chart", { of: data(0), kind: lit("bar"), x: lit("d"), y: lit(["a", "b"]), format: lit("number") }), { 0: big });
    expect(wide).toContain(">1,200<");
    // "1,200" is five characters of about 7px and 14px of air: 49px, where a short number keeps 36px. The names
    // under the chart start where the plot does.
    expect(wide).toContain('x1="49"');
    expect(wide).toContain('style="margin-left:49px"');
    const short = one(node("Chart", { of: data(0), kind: lit("bar"), x: lit("d"), y: lit(["a", "b"]) }), { 0: rows });
    expect(short).toContain('x1="36"');
    expect(short).toContain('style="margin-left:36px"');
  });
  it("marks a chart of single bars with room over each for its number, for screens with nothing to point with", () => {
    const chart = (kind: string, y: unknown) => one(node("Chart", { of: data(0), kind: lit(kind), x: lit("d"), y: lit(y) }), { 0: rows });
    expect(chart("bar", "a")).toContain('class="is-roomy"');
    expect(chart("bar", ["a", "b"])).not.toContain("is-roomy");
    expect(chart("line", "a")).not.toContain("is-roomy");
  });
});

describe("Form and Button", () => {
  const field = (p: Record<string, unknown>) => node("Field", Object.fromEntries(Object.entries(p).map(([k, v]) => [k, lit(v)])));
  it("renders typed fields with labels bound to their controls", () => {
    const out = html({ tree: treeOf([node("Form", { action: lit("go"), submit: lit("Send") }, [
      field({ name: "a", label: "Name", type: "text", required: true }),
      field({ name: "b", label: "Count", type: "number", min: 1, max: 9, default: 3 }),
      field({ name: "c", label: "On", type: "boolean" }),
      field({ name: "d", label: "Kind", type: "select", choices: [{ label: "One", value: "1" }, { label: "Two", value: "2" }], default: "2" }),
      field({ name: "e", label: "Notes", type: "text", multiline: true }),
    ])]) });
    for (const label of ["Name", "Count", "On", "Kind", "Notes"]) expect(out).toContain(label);
    expect(out).toContain('type="number"');
    expect(out).toContain('type="checkbox"');
    expect(out).toContain("<textarea");
    expect(out).toContain('min="1"');
    // The select is the dashboard's own, never the computer's menu: closed, it shows the choice the page set, and its list isn't drawn until it opens.
    expect(out).toContain(">Two<");
    expect(out).not.toContain(">One<");
    expect(out).not.toContain("<option");
    expect(out).toContain(">Send<");
  });
  it("labels the submit with our word when the page has none", () => {
    expect(html({ tree: treeOf([node("Form", { action: lit("go") }, [field({ name: "a", label: "A", type: "text" })])]), catalog: { Submit: "Enviar" } })).toContain(">Enviar<");
  });
  it("renders a Button's label as text", () => {
    const out = html({ tree: treeOf([node("Button", { action: lit("m"), label: lit("<script>x</script>") })]) });
    expect(out).toContain("&lt;script&gt;x&lt;/script&gt;");
    expect(out).not.toContain("<script>");
  });
});

describe("Image", () => {
  const img = (src: unknown) => html({ tree: treeOf([node("Image", { src: lit(src), alt: lit("An <b>alt</b>"), width: lit(64) })]) });
  it("loads an allowed https source through the image proxy only", () => {
    const out = img("https://cdn.discordapp.com/avatars/1/2.png");
    expect(out).toContain('src="/api/pages/img?u=https%3A%2F%2Fcdn.discordapp.com%2Favatars%2F1%2F2.png"');
    expect(out).toContain('referrerPolicy="no-referrer"'); // React 19 static markup keeps the camel case
    expect(out).toContain('alt="An &lt;b&gt;alt&lt;/b&gt;"');
  });
  it.each(["http://cdn.discordapp.com/a.png", "https://evil.example/a.png", "javascript:alert(1)", "data:image/png;base64,AAAA", "https://cdn.discordapp.com@evil.example/a.png", "//cdn.discordapp.com/a.png", 42])("draws no <img> for %s", src => {
    const out = img(src);
    expect(out).not.toContain("<img");
    expect(out).toContain("An &lt;b&gt;alt&lt;/b&gt;");
  });
});

describe("Tabs", () => {
  it("mounts only the first tab, so data in the others loads when they open", () => {
    const asked: number[][] = [];
    html({
      tree: treeOf([node("Tabs", {}, [
        node("Tab", { title: lit("One") }, [node("Text", {}, [lit("first")])]),
        node("Tab", { title: lit("Two") }, [node("Stat", { label: lit("L"), value: data(1, "x") })]),
      ])], [{ name: "a", args: {} }, { name: "b", args: {} }]),
      asked,
    });
    expect(asked.flat()).not.toContain(1);
  });
  it("lists every tab title as a tab", () => {
    const out = html({ tree: treeOf([node("Tabs", {}, [node("Tab", { title: lit("One") }, [node("Text", {}, [lit("a")])]), node("Tab", { title: lit("<Two>") }, [node("Text", {}, [lit("b")])])])]) });
    expect(out.match(/role="tab"/g)).toHaveLength(2);
    expect(out).toContain("&lt;Two&gt;");
  });
});

describe("Settings", () => {
  it("hands its fields to the settings form", () => {
    expect(html({ tree: treeOf([node("Settings", { fields: lit(["a", "b"]) })]) })).toContain('data-settings="a,b"');
    expect(html({ tree: treeOf([node("Settings")]) })).toContain('data-settings="all"');
  });
});

describe("states", () => {
  const failed = (status: number, code: string, extra: Record<string, unknown> = {}) => ({ status: "error" as const, error: { status, code, message: "boom: TypeError at line 3", ...extra } });
  const out = (state: ReturnType<typeof failed>, owner = true) => one(node("Stat", { label: lit("L"), value: data(0, "x") }), { 0: state }, { isOwner: owner });

  // In place of a table the failed block is the tall kind; anything else gets the one-line kind.
  const table = (owner: boolean) => one(node("Table", { of: data(0), columns: lit([{ key: "x", label: "X" }]) }), { 0: failed(500, "handler_error", { runId: "run_9" }) }, { isOwner: owner });
  const CLOSED = /Try again\.<\/p>.*>Retry<\/button>.*<button[^>]*aria-expanded="false"[^>]*>Details</s;
  const HIDDEN = /<p[^>]*\shidden=""[^>]*>boom: TypeError at line 3 · Run run_9<\/p>/;

  it("an inline error with Retry; the owner also has what the bot said and the run id, behind a closed Details", () => {
    const o = out(failed(500, "handler_error", { runId: "run_9" }));
    expect(o).toContain("Couldn&#x27;t load this. Try again.");
    expect(o).toContain(">Retry<");
    // "Details" comes after the sentence and Retry and starts closed: the line it opens is there once, hidden.
    expect(o).toMatch(CLOSED);
    expect(o).toMatch(HIDDEN);
    expect(o.match(/boom/g)).toHaveLength(1);
  });
  it("the same in place of a table: the sentence, Retry, then the owner's closed Details", () => {
    const o = table(true);
    expect(o).toContain('class="dash-empty is-error"');
    expect(o).toMatch(CLOSED);
    expect(o).toMatch(HIDDEN);
    expect(o.match(/boom/g)).toHaveLength(1);
  });
  it("no Details for anyone who isn't the owner: neither the bot's message nor the run", () => {
    for (const o of [out(failed(500, "handler_error", { runId: "run_9" }), false), table(false)]) {
      expect(o).toContain("Couldn&#x27;t load this. Try again.");
      expect(o).toContain(">Retry<");
      expect(o).not.toContain("Details");
      expect(o).not.toContain("aria-expanded");
      expect(o).not.toContain("boom");
      expect(o).not.toContain("run_9");
    }
  });
  it("403 says access is gone, with no retry", () => {
    const o = out(failed(403, "forbidden"));
    expect(o).toContain("You no longer have access");
    expect(o).not.toContain(">Retry<");
  });
  it("409 version_changed asks for a reload", () => {
    const o = out(failed(409, "version_changed"));
    expect(o).toContain("This page was updated. Reload");
    expect(o).toContain(">Reload<");
  });
  it("429, shown once its one more try failed too, says when to try again and promises no try of its own", () => {
    const o = out(failed(429, "rate_limited", { retryAfterMs: 4200 }));
    expect(o).toContain("Too many updates. Try again in 5 s.");
    expect(o).not.toContain("trying again");
  });
  it("our words go through the catalog", () => {
    expect(one(node("Table", { of: data(0), columns: lit([]) }), { 0: ready([]) }, { catalog: { "Nothing here yet.": "Aún no hay nada aquí" } })).toContain("Aún no hay nada aquí");
  });
});

describe("what the tree can't do", () => {
  it("draws an unknown component as nothing", () => {
    const out = html({ tree: treeOf([node("Marquee" as never, {}, [lit("x")])]) });
    expect(out).not.toContain("Marquee");
  });
  it("never passes a className or style prop through", () => {
    const out = html({ tree: treeOf([node("Text", { className: lit("evil"), style: lit("color:red") } as never, [lit("hi")])]) });
    expect(out).not.toContain("evil");
    expect(out).not.toContain("color:red");
  });
});
