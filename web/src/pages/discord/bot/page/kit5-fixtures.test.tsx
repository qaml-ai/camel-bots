import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { prunePage, type PageTree } from "@shared/pages";
import type { DataState, PictureSource } from "./host";
import { html, ready } from "./test-host";

vi.mock("sonner", async original => ({ ...(await original<typeof import("sonner")>()), toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values) }) };
});

/**
 * The compiler's own kit 5 trees (tests/fixtures/pages/kit5/*.json, written by src/shared/pages/compile.ts from their
 * `.tsx.txt`, as the server compiles a bot's page), drawn by this renderer: every one draws, and each new part shows as it should.
 * Not only hand-written mocks: a shape the compiler writes that the renderer reads otherwise fails here.
 */

const DIR = new URL("../../../../../../tests/fixtures/pages/kit5/", import.meta.url);
const AT = "2026-11-21T01:30:00.000Z";
const PIC = "pic_abcdefghijklmnopqrstuvwxyz";
const FORM = { title: "Bug report", fields: [{ type: "text", content: "Ask <@&1181000000000000001>." }, { id: "what", label: "What happened?", style: "paragraph" }] };
const ROWS = [
  { id: 1, name: "Rin", enabled: true, on: true, isMe: false, flags: { isMe: false }, at: AT, tz: "Asia/Tokyo", dialog: FORM, banner: PIC, help: "A banner.", pictures: [] },
  { id: 2, name: "Mika", enabled: false, on: false, isMe: true, flags: { isMe: true }, at: AT, tz: "UTC", dialog: FORM, banner: "", help: "A banner.", pictures: [] },
];
/** What each fetch answers, by name, whatever its args. */
const ANSWERS: Record<string, unknown> = {
  server: { at: AT, tz: "America/New_York", title: "Server" },
  events: { rows: [{ at: AT }], tz: "Asia/Tokyo" },
  rows: ROWS,
  panels: ROWS,
  categories: ROWS,
  category: { questions: [{ label: "What happened?" }] },
  preview: { answer: "It matches the trigger.", label: "Answers", tone: "success", message: { content: "Hi there" } },
  dialog: { ...FORM },
  welcome: { banner: PIC },
};
const LINKS = { [PIC]: "https://pics.example/p/1.png?sig=a" };

/**
 * A fixture's tree, as the server serves it to the bot's owner. The compiler wrote `<name>.json` from `<name>.tsx.txt`,
 * and tests/pages-compiler.test.ts holds it to the compiler's bytes; the web project doesn't import the compiler, whose
 * `typescript` dependency is the server's.
 */
function compiled(file: string): PageTree {
  const tree = JSON.parse(readFileSync(new URL(file.replace(/\.tsx\.txt$/, ".json"), DIR), "utf8")) as PageTree;
  return prunePage({ ...tree, sourceHash: "fixture" }, "owner")!;
}
const pictures: PictureSource = { on: true, useList: () => ({ loading: false, error: null, retry: () => {} }), upload: async () => { throw new Error("no"); }, remove: async () => {} };
function drawn(file: string): string {
  const tree = compiled(file);
  const data: Record<number, DataState> = {};
  tree.data.forEach((fetch, index) => { data[index] = { ...ready(structuredClone(ANSWERS[fetch.name])), ...(fetch.name === "welcome" ? { pictures: LINKS } : {}) } as DataState; });
  return html({ tree, data, config: { zone: "Europe/Paris", help: "Pick carefully.", banner: "", id: "x" }, pictures, pictureHost: "pics.example" });
}

const FILES = readdirSync(DIR).filter(file => file.endsWith(".tsx.txt") && !file.startsWith("refuse-")).sort();

describe("the compiler's kit 5 fixtures, drawn", () => {
  it("are all here, and each draws without failing", () => {
    expect(FILES.length).toBeGreaterThanOrEqual(20);
    for (const file of FILES) expect(drawn(file), file).toContain('class="dash-page"');
  });
  it("shows times on the named clocks, with the zone after a column's label", () => {
    const shown = drawn("shown-zones.tsx.txt");
    // America/New_York: 8:30 PM the day before; the Table's columns UTC, Paris (a setting), and a relative one unnamed.
    expect(shown).toContain("Nov 20, 2026, 8:30 PM");
    expect(shown).toMatch(/>When<span class="dash-th-zone"> · (<!-- -->)?UTC time<\/span>/);
    expect(shown).toMatch(/>Local<span class="dash-th-zone"> · (<!-- -->)?Paris time<\/span>/);
    expect(shown).toMatch(/>Server<\/th>/);
    const fromData = drawn("data-zones.tsx.txt");
    expect(fromData).toContain("Nov 20, 2026, 8:30 PM");
    expect(fromData).toContain("New York time");
  });
  it("fades a row's Button and Switch by `disabledUnless`, and lights the viewer's own rows", () => {
    const off = drawn("disabled-unless.tsx.txt").split('<li class="dash-item').slice(1);
    expect(off[0]).not.toContain('disabled=""');
    expect(off[1]).toMatch(/<button[^>]*disabled=""/);
    expect(off[1]).toMatch(/role="switch"[^>]*disabled=""/);
    const lit = drawn("highlight.tsx.txt");
    expect(lit).toMatch(/<li class="[^"]*is-lit" aria-current="true">.*?Mika/);
    expect(lit).toMatch(/<tr role="row" class="is-lit" aria-current="true">.*?Mika/);
  });
  it("draws a Form's Text and its live Text and Tag where written, and its live Message and Modal beside the fields", () => {
    expect(drawn("form-text.tsx.txt")).toContain("<span>Choose carefully. </span><bdi>Pick carefully.</bdi>");
    const live = drawn("live-parts.tsx.txt");
    expect(live).toMatch(/<div class="dash-form-live" role="status">.*It matches the trigger\./s);
    expect(live).toMatch(/<div class="dash-form-live" role="status"><span class="dash-tag[^"]*"[^>]*>.*?Answers/s);
    expect(live).toContain("dash-form-preview-box is-modal");
    expect(live).toContain("Hi there");
    expect(live).not.toContain("Not saved yet");
    expect(drawn("live-show-if.tsx.txt")).toContain("dash-form-live");
    expect(drawn("live-modal.tsx.txt")).toMatch(/<aside class="dash-form-preview".*aria-label="Bug report" class="dash-dmo"/s);
  });
  it("draws a Discord form on the page, its mentions nameless", () => {
    const out = drawn("modal.tsx.txt");
    expect(out).toContain('aria-label="Bug report" class="dash-dmo"');
    expect(out).toContain("@<bdi>role</bdi>");
  });
  it("draws picture fields: a filled one from its signed link, an empty one's drop area, in a Form and a FieldList", () => {
    const form = drawn("picture-form.tsx.txt");
    expect(form).toContain('<img src="https://pics.example/p/1.png?sig=a"');
    expect(form).toContain("dash-picture-drop");
    const list = drawn("picture-list.tsx.txt");
    expect(list).toContain("dash-picture");
  });
  it("draws a Form's Submits, and a list in a window that opens another window", () => {
    expect(drawn("submits.tsx.txt")).toMatch(/Save and post.*Send me a test.*Save/s);
    expect(drawn("inner-list.tsx.txt")).toContain("Rin");
  });
});
