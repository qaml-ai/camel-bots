import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { prunePage, type PageNode, type PageTree } from "@shared/pages";
import { KIT2_TREES } from "@/api/mock/pages-kit2-trees";
import { KIT, rowKeys } from "./render";
import { bidiParts, html, lit, ready, treeOf } from "./test-host";
import { holdHead, LIFT_MOST, liftToFit, windowLayout, windowsOf } from "./window";

/** Kit 2 as the page draws it (docs/design/pages.md, Kit 2): `when`, tiles, the info box, facts, rows, windows, the reload line. */

const row = (...path: Array<string | number>) => ({ row: path });
const data = (index: number, ...path: Array<string | number>) => ({ data: index, path });
const node = (t: PageNode["t"], p: PageNode["p"] = {}, c?: PageNode["c"], extra: Partial<PageNode> = {}): PageNode => ({ t, p, ...(c ? { c } : {}), ...extra });
const text = (words: string, p: PageNode["p"] = {}) => node("Text", p, [lit(words)]);
const button = (label: string, p: PageNode["p"] = {}) => node("Button", { action: lit("m"), label: lit(label), ...p });
const failed = (code = "handler_error", message = "boom") => ({ status: "error" as const, error: { status: code === "refused" ? 400 : 500, code, message } });
const tree = (kids: PageNode[], fetches = 2) => treeOf(kids, Array.from({ length: fetches }, (_, i) => ({ name: `d${i}`, args: {} })));
const fixture = (id: string) => KIT2_TREES.find(t => t.id === id)!;

describe("when (7.2)", () => {
  it("hides a part for each nothing: false, 0, empty, null, missing, an empty list", () => {
    for (const value of [false, 0, "", null, [], undefined]) {
      const out = html({ tree: tree([text("shown?", { when: data(0, "x") })]), data: { 0: ready(value === undefined ? {} : { x: value }) } });
      expect(out).not.toContain("shown?");
    }
    expect(html({ tree: tree([text("shown?", { when: data(0, "x") })]), data: { 0: ready({ x: "yes" }) } })).toContain("shown?");
  });
  it("hides a part while its when loads and when it fails: no loading shape, no error", () => {
    const loading = html({ tree: tree([text("shown?", { when: data(0, "x") })]) });
    expect(loading).not.toContain("shown?");
    expect(loading).not.toContain("aria-busy");
    const broken = html({ tree: tree([text("shown?", { when: data(0, "x") })]), data: { 0: failed() } });
    expect(broken).not.toContain("shown?");
    expect(broken).not.toContain("role=\"alert\"");
  });
  it("hides a Section whose every part is hidden, with its title", () => {
    const out = html({ tree: tree([node("Section", { title: lit("Raid mode") }, [text("a", { when: data(0, "x") }), button("End", { when: data(0, "x") })])]), data: { 0: ready({ x: false }) } });
    expect(out).not.toContain("Raid mode");
  });
  it("puts Buttons that follow each other on one line, and a hidden one leaves no gap", () => {
    const out = html({ tree: tree([button("One"), button("Two", { when: data(0, "no") }), button("Three"), button("Four")]), data: { 0: ready({ no: false }) } });
    expect(out.match(/class="dash-btns"/g)).toHaveLength(1);
    expect(out).toMatch(/class="dash-btns">(?:(?!<\/div>).)*One(?:(?!<\/div>).)*Three(?:(?!<\/div>).)*Four/s);
    expect(out).not.toContain(">Two<");
  });
});

describe("a row of tiles (K9, 7.5)", () => {
  const stats = (indexes: number[]) => indexes.map((index, i) => node("Stat", { label: lit(`Tile ${i}`), value: data(index, "n") }));
  it("says one message with one Retry when every tile failed", () => {
    const out = html({ tree: tree(stats([0, 0, 0, 0])), data: { 0: failed() } });
    expect(out.match(/Couldn&#x27;t load this\. Try again\./g)).toHaveLength(1);
    expect(out.match(/>Retry</g)).toHaveLength(1);
    expect(out).toContain("dash-row-failed is-tall");
  });
  it("keeps the good tiles and the one tile's own error when only some failed", () => {
    const out = html({ tree: tree(stats([0, 0, 1, 1])), data: { 0: ready({ n: 5 }), 1: failed() } });
    expect(out.match(/>5</g)).toHaveLength(2);
    expect(out.match(/Couldn&#x27;t load this/g)).toHaveLength(2);
    expect(out).not.toContain("dash-row-failed");
  });
  it("says the bot's words once when every tile was refused with the same ones", () => {
    const out = html({ tree: tree(stats([0, 0, 0, 0])), data: { 0: failed("refused", "Only staff can see this.") } });
    expect(out.match(/Only staff can see this\./g)).toHaveLength(1);
    expect(out).not.toContain("Couldn&#x27;t load this");
  });
});

describe("a Section with a tone (7.6)", () => {
  it("draws Discord's info box for both tones, its buttons on their own line under its words", () => {
    for (const tone of ["danger", "warning"]) {
      const out = html({ tree: tree([node("Section", { tone: lit(tone), title: lit("Possible raid") }, [text("Started 4 minutes ago."), button("End raid mode"), button("Ban the spam accounts", { tone: lit("danger") })])]) });
      expect(out).toContain(`class="dash-info is-${tone}"`);
      expect(out).toContain('role="group" aria-label="Possible raid"');
      expect(out).toMatch(/class="dash-info-text">.*Started 4 minutes ago\..*<\/div><div class="dash-info-acts">.*End raid mode.*Ban the spam accounts/s);
    }
  });
  it("is a plain Section for a tone it does not know", () => {
    const out = html({ tree: tree([node("Section", { tone: lit("info"), title: lit("Note") }, [text("words")])]) });
    expect(out).not.toContain("dash-info");
    expect(out).toContain("dash-card");
  });
  it("is hidden while its when's data loads", () => {
    const out = html({ tree: tree([node("Section", { tone: lit("danger"), title: lit("Possible raid"), when: data(0, "raid") }, [text("x")])]) });
    expect(out).not.toContain("dash-info");
    // A polite line for a screen reader is always there, empty until the box shows.
    expect(out).toContain('aria-live="polite"');
  });
});

describe("facts (7.7)", () => {
  const fact = (title: string, value: PageNode, p: PageNode["p"] = {}) => node("Section", { title: lit(title), fact: lit(true), ...p }, [value]);
  it("draws a small label over its value with no card, the same on the page and in a card", () => {
    const page = html({ tree: tree([fact("Joined", text("June 14, 2023"))]) });
    expect(page).toContain('<dl class="dash-facts"><div class="dash-fact"><dt class="dash-fact-label">Joined</dt><dd class="dash-fact-value">');
    expect(page).not.toContain("dash-card");
    const card = html({ tree: tree([node("Section", { title: lit("Member") }, [fact("Joined", text("x")), fact("User ID", text("1"))])]) });
    // A titled Section that holds only facts stays a card.
    expect(card.match(/class="dash-card"/g)).toHaveLength(1);
    expect(card).toContain("dash-fact-label\">User ID<");
  });
  it("puts facts that follow each other in one row, and a hidden one leaves no hole", () => {
    const out = html({ tree: tree([fact("A", text("1")), fact("B", text("2"), { when: data(0, "no") }), fact("C", text("3"))]), data: { 0: ready({ no: false }) } });
    expect(out.match(/<dl class="dash-facts">/g)).toHaveLength(1);
    expect(out.match(/class="dash-fact"/g)).toHaveLength(2);
  });
  it("puts each fact in a one-across Section on its own row", () => {
    expect(html({ tree: tree([node("Section", { columns: lit(1) }, [fact("Why", text("Because.")), fact("Reason", text("Spam."))])]) })).toContain('<dl class="dash-facts is-one">');
  });
  it("draws a hand-made fact with two parts as a plain Section", () => {
    const out = html({ tree: tree([node("Section", { title: lit("Broken"), fact: lit(true) }, [text("a"), text("b")])]) });
    expect(out).not.toContain("dash-fact");
    expect(out).toContain("dash-card");
  });
  it("says one message when every fact in a row failed", () => {
    const out = html({ tree: tree([fact("A", node("Text", {}, [data(0, "a")])), fact("B", node("Text", {}, [data(0, "b")]))]), data: { 0: failed() } });
    expect(out.match(/Couldn&#x27;t load this/g)).toHaveLength(1);
  });
});

describe("a List's row (13.1)", () => {
  const list = (template: PageNode, rows: unknown[], p: PageNode["p"] = {}, kids: PageNode[] = []) => html({ tree: tree([node("List", { of: data(0), ...p }, undefined, { row: template }), ...kids]), data: { 0: ready(rows) } });
  const flagged = node("Section", {}, [
    node("Person", { name: row("name"), avatar: row("avatar"), time: row("at") }),
    node("Tag", { text: row("tag"), tone: row("tone") }),
    node("Text", { quote: lit(true) }, [row("text")]),
    node("Text", { size: lit("sm"), tone: lit("muted") }, [row("rule")]),
    node("Text", { size: lit("sm"), tone: lit("muted"), when: row("ai_line") }, [row("ai_line")]),
    node("DiscordLink", { channel: row("channel_id"), name: row("channel_name") }),
    button("Undo"),
  ]);
  const mika = { name: "mika", avatar: null, at: Date.now(), tag: "Removed", tone: "default", text: "free nitro", rule: "No scam links", ai_line: "", channel_id: "930000000000000001", channel_name: "trading" };
  it("draws a row that starts with a Person as a message: picture column, name, quote, a dot line, side cells", () => {
    const out = list(flagged, [mika]);
    expect(out).toContain('class="dash-list is-msgs has-tag has-acts"');
    expect(out).toContain('class="dash-item dash-msg"');
    expect(out).toContain('class="dash-msg-pic"');
    expect(out).toMatch(/class="dash-msg-name"><bdi[^>]*>mika</);
    // A quote takes its direction from its own words (spec 9.2).
    expect(out).toContain('<blockquote dir="auto" class="dash-quote">free nitro</blockquote>');
    expect(out).toMatch(/class="dash-msg-tag">.*Removed/s);
    expect(out).toMatch(/class="dash-msg-acts">.*Undo/s);
  });
  it("joins small parts with a dot each, and a hidden one takes its dot with it", () => {
    const out = list(flagged, [mika]);
    const line = /<div class="dash-meta">(.*?)<\/div>/s.exec(out)![1]!;
    expect(line.match(/class="dash-meta-i"/g)).toHaveLength(2);
    expect(line).toContain("No scam links");
    expect(line).toContain(">trading</bdi>");
  });
  it("ends a row on a chevron when it opens a window and shows no Button, decided row by row from the Buttons that show (13.7)", () => {
    const window = node("Window", { id: lit("case"), title: lit("Case") }, undefined, { row: node("Section", {}, [text("in the window")]) });
    const history = node("Section", {}, [node("Person", { name: row("name"), avatar: row("avatar"), time: row("at") }), node("Text", { size: lit("sm") }, [row("case_line")])]);
    const opens = list(history, [mika, mika], { opens: lit("case") }, [window]);
    expect(opens.match(/class="dash-msg-go"/g)).toHaveLength(2);
    expect(opens).toMatch(/<button type="button" class="dash-msg-name dash-open">/);
    // A Button that `when` hides in one row: that row ends on the chevron in the Buttons' place, the other shows its
    // Button and no chevron. The list keeps a place for the chevron, since a row can show no Button.
    const withButton = node("Section", {}, [...(history.c as PageNode[]), button("Undo", { when: row("can_undo") })]);
    const some = list(withButton, [{ ...mika, can_undo: true }, { ...mika, name: "kato", can_undo: false }], { opens: lit("case") }, [window]);
    expect(some).toContain('class="dash-list is-msgs has-acts has-go"');
    expect(some.match(/class="dash-msg-go"/g)).toHaveLength(1);
    expect(some.match(/>Undo</g)).toHaveLength(1);
    expect(some).toMatch(/<li class="dash-item dash-msg is-opens is-short">(?:(?!<\/li>).)*>Undo<(?:(?!<\/li>).)*<\/li><li class="dash-item dash-msg is-opens is-go is-short">(?:(?!<\/li>).)*kato(?:(?!<\/li>).)*class="dash-msg-go"/s);
    expect(some).not.toMatch(/is-go[^"]*">(?:(?!<\/li>).)*class="dash-msg-acts"/s);
    // A Button with no `when` always shows: no row ends on a chevron, and the list keeps no place for one.
    const always = list(node("Section", {}, [...(history.c as PageNode[]), button("Undo")]), [mika], { opens: lit("case") }, [window]);
    expect(always).not.toContain("dash-msg-go");
    expect(always).not.toContain("has-go");
  });
  it("ends a plain row on a chevron the same way, row by row", () => {
    const window = node("Window", { id: lit("case"), title: lit("Case") }, undefined, { row: node("Section", {}, [text("in the window")]) });
    const plain = node("Section", {}, [text("Warned", {}), node("Text", { size: lit("sm") }, [row("by")]), button("Remove strike", { when: row("counts") })]);
    const out = list(plain, [{ by: "by Rowan", counts: true }, { by: "by kai", counts: false }], { opens: lit("case") }, [window]);
    expect(out.match(/class="dash-msg-go"/g)).toHaveLength(1);
    expect(out).toMatch(/by kai(?:(?!<\/li>).)*class="dash-msg-go"/s);
  });
  it("is no button at all when its Window is not in the tree this tab got", () => {
    const history = node("Section", {}, [node("Person", { name: row("name"), avatar: row("avatar") })]);
    const out = list(history, [mika], { opens: lit("case") });
    expect(out).not.toContain("dash-open");
    expect(out).not.toContain("is-opens");
    expect(out).not.toContain("dash-msg-go");
  });
  it("keeps a row that does not start with a Person as parts, with its Tag at the end of the first line", () => {
    const record = node("Section", {}, [node("Text", {}, [row("what")]), node("Tag", { text: row("tag"), tone: row("tone") }), node("Text", { size: lit("sm") }, [row("by")]), node("Text", { size: lit("sm") }, [row("case_line")])]);
    const out = list(record, [{ what: "Warned", tag: "Strike", tone: "warning", by: "by Rowan", case_line: "Case 987" }]);
    expect(out).toMatch(/class="dash-row-first"><div class="dash-row-lead"><p[^>]*><bdi>Warned<\/bdi><\/p><\/div><div class="dash-row-tags">/);
    expect(out).toMatch(/<div class="dash-meta"><span class="dash-meta-i"><span><bdi>by Rowan<\/bdi><\/span><\/span><span class="dash-meta-i"><span><bdi>Case 987/);
  });
  it("puts each value of a message's dot line and of a row's opening words in a box of its own direction (spec 9.2)", () => {
    // A U+202E in a value cannot reorder the page's words around it.
    const warned = node("Text", { size: lit("sm") }, [lit("Warned "), row("rule"), lit(" today")]);
    const message = list(node("Section", {}, [node("Person", { name: row("name"), avatar: row("avatar"), time: row("at") }), warned]), [{ ...mika, rule: "\u202Eevil" }]);
    const line = /<div class="dash-meta">(.*?)<\/div>/s.exec(message)![1]!;
    expect(bidiParts(line)).toEqual({ boxes: ["\u202Eevil"], outside: "Warned [bdi] today" });
    // A plain row that opens a window: its first Text is the button that opens it.
    const window = node("Window", { id: lit("case"), title: lit("Case") }, undefined, { row: node("Section", {}, [text("in the window")]) });
    const opens = list(node("Section", {}, [node("Text", {}, [lit("Warned "), row("rule"), lit(" today")])]), [{ rule: "\u202Eevil" }], { opens: lit("case") }, [window]);
    const lead = /<button type="button" class="dash-open dash-open-lead">(.*?)<\/button>/s.exec(opens)![1]!;
    expect(bidiParts(lead)).toEqual({ boxes: ["\u202Eevil"], outside: "Warned [bdi] today" });
  });
  it("puts a plain row's last Buttons in a cell of their own after its words; a Button written before other parts stays in them", () => {
    const record = node("Section", {}, [node("Text", {}, [row("what")]), node("Tag", { text: row("tag"), tone: row("tone") }), node("Text", { size: lit("sm") }, [row("by")]), button("Remove strike", { when: row("counts") })]);
    const out = list(record, [{ what: "Removed", tag: "Strike", tone: "warning", by: "by warden", counts: true }, { what: "Warned", tag: "Kept", tone: "default", by: "by Rowan", counts: false }]);
    expect(out.match(/class="dash-item has-end/g)).toHaveLength(1);
    expect(out.match(/class="dash-btns dash-row-end"/g)).toHaveLength(1);
    expect(out).toMatch(/<li class="dash-item has-end is-short"><div class="dash-row-body">(?:(?!<\/li>).)*by warden(?:(?!<\/li>).)*<\/div><div class="dash-btns dash-row-end">(?:(?!<\/li>).)*Remove strike/s);
    // A row with no Tag and no window: its words, then the Buttons' cell.
    const bare = list(node("Section", {}, [text("Warned"), button("One"), button("Two")]), [{}]);
    expect(bare).toMatch(/<li class="dash-item has-end is-short"><div class="dash-row">(?:(?!<\/li>).)*Warned(?:(?!<\/li>).)*<\/div><div class="dash-btns dash-row-end">(?:(?!<\/div>).)*One(?:(?!<\/div>).)*Two/s);
    // A Button with words after it, and a row of Buttons alone, keep their Buttons in the words.
    expect(list(node("Section", {}, [text("a"), button("One"), text("b")]), [{}])).not.toContain("dash-row-end");
    expect(list(node("Section", {}, [button("One"), button("Two")]), [{}])).not.toContain("dash-row-end");
  });
  it("puts every row's Tag after its first words when the list's last Buttons take a column, a row whose Buttons are hidden too", () => {
    const record = node("Section", {}, [node("Text", {}, [row("what")]), node("Tag", { text: row("tag") }), button("Remove strike", { when: row("counts") })]);
    const out = list(record, [{ what: "Removed", tag: "Undone", counts: true }, { what: "Banned", tag: "Undone", counts: false }]);
    // The list says it (index.css puts the Tag after the words for its every row), not each row with a Button.
    expect(out).toMatch(/<ul class="dash-list[^"]* has-ends[ "]/);
    expect(out.match(/class="dash-item has-end/g)).toHaveLength(1);
    expect(out.match(/class="dash-row-first"/g)).toHaveLength(2);
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    expect(css).toContain('.dash-list.has-ends > .dash-item:where([data-room~="560"] *) > .dash-row-body > .dash-row-first { justify-content: flex-start; gap: 8px; }');
    expect(css).toContain(".dash-list.has-ends > .dash-item:where(.dash-window-body *) > .dash-row-body > .dash-row-first { justify-content: flex-start; gap: 8px; }");
    expect(css).not.toMatch(/\.dash-item\.has-end[^{]*> \.dash-row-body > \.dash-row-first/);
    // A list whose rows have no last Buttons keeps its Tags at the right end.
    expect(list(node("Section", {}, [node("Text", {}, [row("what")]), node("Tag", { text: row("tag") })]), [{ what: "Warned", tag: "Kept" }])).not.toContain("has-ends");
  });
  it("draws a plain row's first words as its name when a line comes under them: 500, in the strong colour", () => {
    const named = (first: PageNode, ...rest: PageNode[]) => /<ul class="([^"]*)"/.exec(list(node("Section", {}, [first, ...rest]), [{ what: "Warned", by: "by kai" }]))![1]!.split(" ");
    const by = node("Text", { size: lit("sm"), tone: lit("muted") }, [row("by")]);
    expect(named(node("Text", {}, [row("what")]), by)).toContain("has-name");
    expect(named(node("Text", { size: lit("md"), tone: lit("default") }, [row("what")]), node("Tag", { text: row("by") }), node("Text", { tone: lit("muted") }, [row("by")]), button("Undo"))).toContain("has-name");
    expect(named(node("Text", {}, [row("what")]), node("DiscordLink", { channel: row("by"), label: lit("here") }))).toContain("has-name");
    // Words with only a Tag or Buttons beside them are no name over anything (a report's message and its Remove it).
    expect(named(node("Text", {}, [row("what")]), button("Remove it"))).not.toContain("has-name");
    expect(named(node("Text", {}, [row("what")]), node("Tag", { text: row("by") }))).not.toContain("has-name");
    // A list of lines, words the bot made small or quiet, a quote, and words that may not show are not a name.
    expect(named(node("Text", {}, [row("what")]))).not.toContain("has-name");
    expect(named(node("Text", { tone: lit("muted") }, [row("what")]), by)).not.toContain("has-name");
    expect(named(node("Text", { size: lit("sm") }, [row("what")]), by)).not.toContain("has-name");
    expect(named(node("Text", { quote: lit(true) }, [row("what")]), by)).not.toContain("has-name");
    expect(named(node("Text", { when: row("what") }, [row("what")]), by)).not.toContain("has-name");
    // A message's name is its Person's.
    expect(named(node("Person", { name: row("what") }), by)).not.toContain("has-name");
    // index.css: the first Text of each row, drawn as words or as the button that opens its window.
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    expect(css).toContain(".dash-list.has-name > .dash-item > .dash-row > p:first-child,\n  .dash-list.has-name > .dash-item > .dash-row-body > .dash-row-first > .dash-row-lead > :is(p, .dash-open-lead):first-child { color: var(--dc-strong); font-weight: 500; }");
  });
  it("draws a Person with a time and a quote after it in a Section as one message, and the Text after a Tag outside it", () => {
    const out = html({ tree: tree([node("Section", {}, [node("Person", { name: lit("dax"), avatar: lit(null), time: lit(Date.now()) }), node("Text", { quote: lit(true) }, [lit("free skins")]), node("Text", { size: lit("sm") }, [lit("It had a file.")]), node("Tag", { text: lit("Urgent"), tone: lit("danger") }), text("after the tag")])]) });
    expect(out.match(/class="dash-msg is-block"/g)).toHaveLength(1);
    expect(out).toMatch(/dash-msg is-block.*free skins.*It had a file\..*<\/div><\/div>.*Urgent.*after the tag/s);
    expect(out).toContain('<blockquote dir="auto" class="dash-quote is-whole">free skins</blockquote>');
  });
  it("loads as three rows drawn as its rows are, with the lines its template will have", () => {
    const loading = (template: PageNode) => html({ tree: tree([node("List", { of: data(0) }, undefined, { row: template })]) });
    const lines = (out: string) => [...out.matchAll(/<div class="dash-item[^"]*"|class="dash-skel-words( is-small)?"/g)].map(m => m[0]);
    // A message: the picture, the name, a line of words for its quote, a line of small print. Its Tag and Buttons draw nothing.
    const flags = loading(flagged);
    expect(flags.match(/class="dash-item dash-msg is-loading"/g)).toHaveLength(3);
    expect(flags.match(/class="dash-msg-head"><span class="dash-skel/g)).toHaveLength(3);
    expect(lines(flags).slice(0, 3)).toEqual(['<div class="dash-item dash-msg is-loading"', 'class="dash-skel-words"', 'class="dash-skel-words is-small"']);
    expect(flags).not.toContain("dash-skel-tag");
    // With no quote it is a short message: the name and its small print.
    const history = loading(node("Section", {}, [node("Person", { name: row("name"), avatar: row("avatar"), time: row("at") }), node("Tag", { text: row("tag"), when: row("tag") }), node("Text", { size: lit("sm") }, [row("by")])]));
    expect(lines(history).slice(0, 2)).toEqual(['<div class="dash-item dash-msg is-loading is-short"', 'class="dash-skel-words is-small"']);
    // A plain row: its first line, a second for the words after it, its small print.
    const record = loading(node("Section", {}, [text("what"), node("Tag", { text: row("tag") }), node("Text", { tone: lit("muted"), when: row("reason") }, [row("reason")]), node("Text", { size: lit("sm") }, [row("by")]), button("Remove strike")]));
    expect(lines(record).slice(0, 4)).toEqual(['<div class="dash-item is-loading"', 'class="dash-skel-words"', 'class="dash-skel-words"', 'class="dash-skel-words is-small"']);
    // One Text alone: one line.
    expect(lines(loading(text("name"))).slice(0, 3)).toEqual(['<div class="dash-item is-loading"', 'class="dash-skel-words"', '<div class="dash-item is-loading"']);
  });
});

describe("a table of people (decisions critic 1, item 3)", () => {
  const window = node("Window", { id: lit("member"), title: lit("Member") }, undefined, { row: node("Section", {}, [text("in the window")]) });
  const columns = lit([
    { key: "name", label: "Member", avatar: "avatar" },
    { key: "strikes", label: "Strikes", format: "number" },
    { key: "next", label: "Next strike" },
    { key: "last_at", label: "Last case", format: "relative" },
    { key: "cases", label: "Cases", format: "number" },
  ]);
  const people = [{ name: "mika", avatar: null, strikes: 3, next: "1 day timeout", last_at: Date.now(), cases: 7 }];
  const table = (p: PageNode["p"], kids: PageNode[] = [window]) => html({ tree: tree([node("Table", { of: data(0), columns, ...p }), ...kids]), data: { 0: ready(people) } });
  it("stays a table at every width: the person pinned first and its row's button, every other column a cell of its own", () => {
    const out = table({ opens: lit("member") });
    expect(out).toContain('class="dash-table is-people is-opens"');
    expect(out).not.toContain("dash-table-fold");
    // The person is the pinned first column, its name the row's button.
    expect(out).toContain('<td role="cell" data-label="Member" class="dash-pin dash-pin-end dash-person-cell"><button type="button" class="dash-open">');
    expect(out).not.toContain("dash-fold");
    expect(out).toContain('data-label="Strikes" class="tabular-nums dash-count-cell"><span class="dash-cell-text">3</span></td>');
    expect(out).toContain('data-label="Next strike" class="dash-text-col"><span class="dash-cell-text">1 day timeout</span></td>');
    expect(out).toContain('data-label="Cases" class="tabular-nums dash-count-cell"><span class="dash-cell-text">7</span></td>');
    expect(out).toContain('<th role="columnheader" scope="col" class="dash-pin dash-pin-end">Member</th>');
    expect(out).toContain('<td role="cell" class="dash-table-go" aria-hidden="true">');
  });
  it("is only a table whose rows open a window and whose first column is a person", () => {
    expect(table({}, [])).toContain('class="dash-table"');
    expect(table({ opens: lit("member") }, [])).not.toContain("is-people");
  });
  it("draws a person in a table cell at 32px, and as a fact's value at 24px", () => {
    expect(table({})).toMatch(/class="dash-person is-cell"><span aria-hidden="true" class="dash-pic dash-avatar[^"]*" style="--size:32px/);
    const fact = html({ tree: tree([node("Section", { title: lit("Invited by"), fact: lit(true) }, [node("Person", { name: lit("kai"), avatar: lit(null) })])]) });
    expect(fact).toMatch(/class="dash-person is-fact"><span aria-hidden="true" class="dash-pic dash-avatar[^"]*" style="--size:24px/);
  });
});

describe("a Window (6.4)", () => {
  it("is found in the page by id, and opens only from rows whose Window is there", () => {
    expect([...windowsOf(fixture("moderation").root).keys()]).toEqual(["member", "case"]);
    const out = html({ tree: fixture("window"), data: { 0: ready({ rows: [{ name: "mika", avatar: null, strikes: 3, user_id: "218340561972840448" }], total: 1 }), 1: ready([{ name: "noor", avatar: null, at: Date.now(), text: "hi" }]) } });
    // The Table's first cell and the List's name are the rows' buttons.
    expect(out.match(/dash-open/g)!.length).toBeGreaterThanOrEqual(2);
    expect(out).toContain("dash-table-go");
  });
  it("lays out the member window: the Person is the head, the record a part of the body, the acts its footer", () => {
    const member = windowsOf(fixture("moderation").root).get("member")!;
    const layout = windowLayout(member.row);
    expect(layout.head?.t).toBe("Person");
    expect(layout.foot.map(b => (b.p?.label as { lit: string }).lit)).toEqual(["Allow appeals", "Warn", "Time out", "Kick", "Ban"]);
    expect(layout.body.some(part => part.t === "Person")).toBe(false);
  });
  it("lays out the case window: its <Text title> is the head, its two small lines the second line", () => {
    const layout = windowLayout(windowsOf(fixture("moderation").root).get("case")!.row);
    expect(layout.head?.p?.title).toEqual(lit(true));
    expect(layout.sub).toHaveLength(2);
    expect(layout.foot.map(b => (b.p?.label as { lit: string }).lit)).toEqual(["Stop appeals", "Right call", "Undo", "Accept", "Keep it"]);
    expect(layout.body[0]?.t).toBe("Section");
  });
  it("for a member: a Window whose every part is an admin's is gone and its rows are not buttons; one pruned part by part still opens", () => {
    const opens: PageNode = node("List", { of: data(0), opens: lit("w") }, undefined, { row: node("Section", {}, [node("Text", {}, [row("name")])]) });
    const page = (window: PageNode): PageTree => ({ ...treeOf([opens, window], [{ name: "people", args: {} }, { name: "secret", args: { member: row("id") } }]), access: "member" });
    const access = { data: { people: "member" as const, secret: "guildAdmin" as const } };
    const adminOnly = node("Window", { id: lit("w"), title: lit("Member") }, undefined, { row: node("Stat", { label: lit("Strikes"), value: data(1, "n") }) });
    const gone = prunePage(page(adminOnly), "member", access)!;
    expect(windowsOf(gone.root).has("w")).toBe(false);
    expect(html({ tree: gone, data: { 0: ready([{ name: "mika", id: "1" }]) } })).not.toContain("dash-open");
    const partly = node("Window", { id: lit("w"), title: lit("Member") }, undefined, { row: node("Section", {}, [node("Person", { name: row("name") }), node("Stat", { label: lit("Strikes"), value: data(1, "n") })]) });
    const kept = prunePage(page(partly), "member", access)!;
    expect(windowsOf(kept.root).has("w")).toBe(true);
    expect(html({ tree: kept, data: { 0: ready([{ name: "mika", id: "1" }]) } })).toContain("dash-open");
  });
  it("keeps its top where it opened while its data lands, so it grows downward; a new screen size centres it again", () => {
    // A window on a screen, laid out as index.css lays it: centred by its margins, at most 85% of the screen, until
    // it is held; then its top is the one it was held at.
    const screen = { height: 1000, content: 512 };
    const props = new Map<string, string>();
    const box = { dataset: {} as DOMStringMap, style: { setProperty: (k: string, v: string) => { props.set(k, v); }, removeProperty: (k: string) => { props.delete(k); return ""; } } as unknown as CSSStyleDeclaration, offsetTop: 0 };
    const listeners = new Set<() => void>();
    const view = {
      getComputedStyle: () => ({ marginTop: box.dataset.held !== undefined ? props.get("--dash-window-top")! : `${(screen.height - Math.min(screen.content, screen.height * 0.85)) / 2}px` }) as CSSStyleDeclaration,
      addEventListener: (_: string, go: () => void) => { listeners.add(go); },
      removeEventListener: (_: string, go: () => void) => { listeners.delete(go); },
    } as unknown as Window;
    const top = () => (box.dataset.held !== undefined ? props.get("--dash-window-top") : "centred");
    const stop = holdHead(box, view);
    // Opened while its record loads (512px): centred, 244px down, and held there.
    expect(top()).toBe("244px");
    // The record lands (850px): the head does not move.
    screen.content = 850;
    expect(top()).toBe("244px");
    // The screen gets shorter: centred again for it, at its height now.
    screen.height = 900;
    for (const go of listeners) go();
    expect(top()).toBe("67.5px");
    // Closed: nothing listens any more.
    stop();
    expect(listeners.size).toBe(0);
    // A browser that answers the margin as written ("auto"): its top in whole pixels, as laid out.
    const odd = { ...box, dataset: {} as DOMStringMap, offsetTop: 312 };
    holdHead(odd, { ...view, getComputedStyle: () => ({ marginTop: "auto" }) as unknown as CSSStyleDeclaration } as unknown as Window)();
    expect(props.get("--dash-window-top")).toBe("312px");
  });
  it("is held only on a computer, under its own top, never past the screen's margin under it", () => {
    const css = readFileSync(new URL("../../../../index.css", import.meta.url), "utf8");
    const wide = css.slice(css.indexOf("@media (min-width: 560px) {\n    .dash-dim.is-stacked"));
    const rule = /\.dash-window\[data-held\] \{([^}]*)\}/.exec(wide.slice(0, wide.indexOf("\n  }\n")))?.[1] ?? "";
    expect(rule).toContain("margin-top: var(--dash-window-top)");
    expect(rule).toContain("margin-bottom: auto");
    expect(rule).toContain("max-height: min(85dvh, calc(92.5dvh - var(--dash-window-top)))");
    // While its first data loads, at least 640px tall (85% of a shorter screen), on a computer only.
    const block = wide.slice(0, wide.indexOf("\n  }\n"));
    expect(block).toContain(".dash-window.is-loading { min-height: min(85dvh, 640px); }");
  });
  it("is lifted once its data is in by what it lacks of the height it wants, when that is 24px or less", () => {
    // A held window: its top, its height as laid out, and its body's words past the bottom.
    const held = (top: number, height: number, over: number) => {
      const props = new Map([["--dash-window-top", `${top}px`]]);
      const body = { scrollHeight: 400 + over, clientHeight: 400 };
      const box = {
        dataset: { held: "" } as DOMStringMap, offsetHeight: height,
        style: { getPropertyValue: (k: string) => props.get(k) ?? "", setProperty: (k: string, v: string) => { props.set(k, v); } } as unknown as CSSStyleDeclaration,
        querySelector: (selector: string) => (selector === ".dash-window-body" ? body : null),
      } as unknown as HTMLElement;
      return { box, top: () => props.get("--dash-window-top") };
    };
    const lift = (top: number, height: number, over: number, screen = 1000) => { const one = held(top, height, over); return { by: liftToFit(one.box, { innerHeight: screen } as Window), top: one.top() }; };
    // A case window 7px short of its content at 1440×1000: lifted 7px, so it fits.
    expect(lift(384, 541, 7)).toEqual({ by: 7, top: "377px" });
    // A record far past what fits: its body scrolls, its head stays.
    expect(lift(180, 745, 105)).toEqual({ by: 0, top: "180px" });
    // A record on a 768px screen, 6.4px short of 85%: lifted to its full height, not by all its rows.
    const laptop = lift(64, 646.4, 200, 768);
    expect(laptop.by).toBeCloseTo(6.4);
    expect(parseFloat(laptop.top!)).toBeCloseTo(57.6);
    // Nothing past the bottom (a short window, shrunk from the bottom): nothing moves.
    expect(lift(180, 548, 0)).toEqual({ by: 0, top: "180px" });
    // Not held (a phone's whole screen): nothing.
    const phone = held(0, 844, 300);
    delete phone.box.dataset.held;
    expect(liftToFit(phone.box, { innerHeight: 844 } as Window)).toBe(0);
    expect(LIFT_MOST).toBe(24);
  });
});

describe("the reload line (1.3)", () => {
  it("shows above a page that needs a newer kit than this tab's, and not on one it knows", () => {
    expect(html({ tree: { ...tree([text("hi")]), kit: KIT + 1 } })).toContain("This page has parts this tab can&#x27;t show yet. Reload the page.");
    expect(html({ tree: { ...tree([text("hi")]), kit: KIT } })).not.toContain("Reload the page");
    expect(html({ tree: { ...tree([text("hi")]), kit: 2 } })).not.toContain("Reload the page");
  });
});

describe("every kit 2 fixture page", () => {
  it("draws without throwing, with its data loading", () => {
    for (const page of KIT2_TREES) expect(() => html({ tree: page })).not.toThrow();
  });
});

describe("rows keyed by who they are (decisions critic 1, item 2)", () => {
  it("keys a row by its id when that is a string or a number, else by its JSON", () => {
    expect(rowKeys([{ id: "a", n: 1 }, { id: 7, n: 2 }, { name: "x" }, "plain", 3, null, [1, 2]]))
      .toEqual(['id:"a"', "id:7", 'row:{"name":"x"}', 'row:"plain"', "row:3", "row:null", "row:[1,2]"]);
    expect(rowKeys([{ id: null }, { id: true }, { id: { n: 1 } }])).toEqual(['row:{"id":null}', 'row:{"id":true}', 'row:{"id":{"n":1}}']);
  });
  it("keeps a string id and a number id that print the same apart", () => {
    const [text, number] = rowKeys([{ id: "1" }, { id: 1 }]);
    expect(text).not.toBe(number);
  });
  it("keys an id that repeats by its row's JSON, and counts only rows that are the same in every field", () => {
    expect(rowKeys([{ id: 7 }, { id: 7, n: 1 }, { id: 7 }, { id: 8 }]))
      .toEqual(['id:7\u0000{"id":7}', 'id:7\u0000{"id":7,"n":1}', 'id:7\u0000{"id":7}#2', "id:8"]);
    expect(rowKeys([{ n: 1 }, { n: 1 }])).toEqual(['row:{"n":1}', 'row:{"n":1}#2']);
    // Ids and rows written like a repeat's key stay their own.
    const keys = rowKeys([{ id: "a" }, { id: "a" }, { id: "a#2" }, { id: '"a"#2' }, "a", "a", 'a"#2']);
    expect(new Set(keys).size).toBe(keys.length);
  });
  it("is a row's own, wherever it sits: a row that moves keeps its key", () => {
    const [a, b, c] = [{ id: "a" }, { name: "b" }, { id: 3 }];
    const before = rowKeys([a, b, c]);
    expect(rowKeys([c, a, b])).toEqual([before[2], before[0], before[1]]);
  });
  it("never hands a row's key to another row with the same id that comes in above it", () => {
    // Two strikes of one id; a third comes in at the top. Before, it took the first's key (`id:"u-7"`), and with it
    // whatever that row held: an open window, typed words.
    const [jo, lu, kit] = [{ id: "u-7", name: "Jo", case: 41 }, { id: "u-7", name: "Lu", case: 40 }, { id: "u-7", name: "Kit", case: 42 }];
    const before = rowKeys([jo, lu]);
    const after = rowKeys([kit, jo, lu]);
    expect(after.slice(1)).toEqual(before);
    expect(before).not.toContain(after[0]);
  });
});
