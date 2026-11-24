import { describe, expect, it } from "vitest";
import type { PageNode } from "@shared/pages";
import { rowLines, tagsFit } from "./message";
import { html, lit, ready, treeOf } from "./test-host";

const person: PageNode = { t: "Person", p: { name: lit("Mika"), time: lit("2026-11-24T10:49:00Z") } };
const member: PageNode = { ...person, p: { ...person.p, detail: { row: ["detail"] } } };
const quote: PageNode = { t: "Text", p: { quote: lit(true) }, c: [lit("See you there.")] };
const button = (label: string): PageNode => ({ t: "Button", p: { action: lit("answer"), label: lit(label) } });
const section = (parts: PageNode[], p?: PageNode["p"]): PageNode => ({ t: "Section", p, c: parts });

function list(row: PageNode, rows: unknown[] = [{ detail: "Moderator" }]) {
  const tree = treeOf([
    { t: "List", p: { of: { data: 0, path: [] }, opens: lit("record") }, row },
    { t: "Window", p: { id: lit("record"), title: lit("Record") }, row: quote },
  ], [{ name: "members", args: {} }]);
  return html({ tree, data: { 0: ready(rows) } });
}

describe("Tags beside a message head on a phone", () => {
  const row = { head: 100, tags: [40, 60], go: false };

  it("fits both pills with their gap and the picture at the exact width", () => {
    expect(tagsFit([row], 260)).toBe(true);
    expect(tagsFit([row], 259)).toBe(false);
  });

  it("allows 120px for all the pills and their gaps together", () => {
    expect(tagsFit([{ ...row, tags: [120] }], 400)).toBe(true);
    expect(tagsFit([{ ...row, tags: [121] }], 400)).toBe(false);
    expect(tagsFit([{ ...row, tags: [58, 58] }], 400)).toBe(true);
    expect(tagsFit([{ ...row, tags: [58, 59] }], 400)).toBe(false);
    expect(tagsFit([{ ...row, tags: [70, 70] }], 400)).toBe(false);
  });

  it("puts the whole list's Tags under if one row runs out of room", () => {
    expect(tagsFit([row, { ...row, head: 141 }, row], 300)).toBe(false);
  });

  it("counts the chevron and its gap as 28px", () => {
    expect(tagsFit([{ ...row, go: true }], 287)).toBe(false);
    expect(tagsFit([{ ...row, go: true }], 288)).toBe(true);
  });

  it("ignores a row with no pills, even with a long head", () => {
    expect(tagsFit([row, { head: 800, tags: [], go: true }], 260)).toBe(true);
  });

  it("defaults to beside for an empty or unmeasured list", () => {
    expect(tagsFit([], 300)).toBe(true);
    expect(tagsFit([row], 0)).toBe(true);
    expect(tagsFit([{ head: 0, tags: [0], go: true }], 1)).toBe(true);
  });
});

describe("a message's detail", () => {
  const afterHead = /class="dash-msg-head">.*?<\/time><\/div><div class="dash-msg-sub"><bdi>Moderator<\/bdi><\/div><blockquote/s;

  it("draws the row's detail between its head and quote", () => {
    expect(list(section([member, quote]))).toMatch(afterHead);
  });

  it("leaves out a detail that was omitted or resolves empty", () => {
    expect(list(person)).not.toContain("dash-msg-sub");
    expect(list(member, [{}, { detail: null }, { detail: "" }])).not.toContain("dash-msg-sub");
  });

  it("draws the same line in a message block once its data is ready", () => {
    const tree = treeOf([section([{ ...person, p: { ...person.p, detail: { data: 0, path: [] } } }, quote])], [{ name: "detail", args: {} }]);
    const block = html({ tree, data: { 0: ready("Moderator") } });
    expect(block).toContain('class="dash-msg is-block"');
    expect(block).toMatch(afterHead);
    expect(html({ tree })).not.toContain("dash-msg-sub");
  });

  it("gives the detail and small print their own lines while the row loads", () => {
    const small: PageNode = { t: "Text", p: { size: lit("sm") }, c: [lit("Away")] };
    expect(rowLines(section([member]))).toMatchObject({ detail: true, small: false });
    expect(rowLines(section([person, small]))).toMatchObject({ detail: false, small: true });
    expect(rowLines(section([member, small]))).toMatchObject({ detail: true, small: true });
  });
});

describe("a row that opens a window", () => {
  it("keeps the chevron after the message's actions when its buttons always show", () => {
    const out = list(section([member, button("Keep"), button("Dismiss")]));
    expect(out).toContain('class="dash-list is-msgs has-acts has-go"');
    expect(out).toMatch(/<li class="[^"]*\bhas-ctl\b[^"]*"/);
    expect(out).toMatch(/class="dash-msg-acts"><button\b.*?>Keep<.*?<\/button><button\b.*?>Dismiss<.*?<\/button><\/div><span class="dash-msg-go"/s);
  });

  it.each(["plain", "titled"])("keeps the chevron after a %s row's button", kind => {
    const words: PageNode = { t: "Text", c: [lit("Review")] };
    const out = list(section([words, button("Keep")], kind === "titled" ? { title: lit("Case") } : {}));
    expect(out).toMatch(/<li class="[^"]*\bhas-ctl\b[^"]*"[^>]*>.*?>Keep<.*?<\/button>.*?class="dash-msg-go"/s);
  });
});
