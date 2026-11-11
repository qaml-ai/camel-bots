import assert from "node:assert/strict";
import { test } from "node:test";
import { offeredFields, pageMessagePaths, pageMentionIds, pagePickerFields, pagePickerProblem, serverPicker, type PagePickerField } from "../src/api/page-fields.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";

const C = "200000000000000001", R = "800000000000000001", U = "300000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const form = (action: string, c: PageNode[], t: "Form" | "Button" = "Form"): PageNode => ({ t, p: { action: { lit: action } }, c });
const tree = (c: PageNode[]): PageTree => ({ v: 1, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "messages", args: {} }, { name: "elsewhere", args: {} }], methods: ["save"], configKeys: [], sourceHash: "test", root: { t: "Page", c } });
const picker = (type: PagePickerField["type"], extra: Partial<PagePickerField> = {}): PagePickerField => ({ name: "picked", type, multiple: false, max: 25, ...extra });

test("picker fields follow method actions through windows and row templates and merge forms", () => {
  const pages = [tree([
    form("save", [field("channel", "channel", { channelTypes: { lit: ["text"] } }), field("old", "text"), field("single", "select")]),
    { t: "Window", row: { t: "List", row: form("save", [field("channel", "channel", { channelTypes: { lit: ["voice"] } }), field("role", "role")], "Button") } },
    form("other", [field("ignored", "member")]),
    field("outside", "date"),
  ]), tree([form("save", [field("picks", "select", { multiple: { lit: true }, max: { lit: 2 }, choices: { lit: [{ label: "First", value: "a" }] } })]),
    form("save", [field("picks", "select", { multiple: { lit: true }, max: { lit: 3 }, choices: { lit: [{ label: "Second", value: "b" }] } })])])];
  const found = pagePickerFields(pages, "save");
  assert.deepEqual(found.map(field => field.name), ["channel", "role", "picks"]);
  assert.deepEqual(found[0].channelTypes, ["text", "voice"]);
  assert.deepEqual(found[2], picker("select", { name: "picks", multiple: true, max: 3, choices: ["a", "b"] }));
  assert.deepEqual(pagePickerFields(pages, "absent"), []);
  for (const max of [undefined, 50]) {
    assert.equal(pagePickerFields([tree([form("save", [field("many", "member", { multiple: { lit: true }, ...(max ? { max: { lit: max } } : {}) })])])], "save")[0].max, 25);
  }
});

test("picker values require ids from the supplied server and the offered channel kinds", () => {
  const targets = { channels: [{ id: C, kind: "text" }], roles: [{ id: R }], members: new Set([U]) };
  for (const [type, id, words] of [["channel", C, "channel"], ["role", R, "role"], ["member", U, "person"]] as const) {
    assert.equal(pagePickerProblem(picker(type), id, targets), null);
    for (const bad of ["", "bad", 42, null, [id], "900000000000000001"]) {
      assert.equal(pagePickerProblem(picker(type), bad, targets), `That ${words} isn't in this server. Pick another.`);
    }
  }
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["voice"] }), C, targets), "That channel isn't in this server. Pick another.");
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["text"] }), C, targets), null);
});

test("multiple picks check shape, size, repeats and every choice, including empty lists", () => {
  const selected = picker("select", { multiple: true, max: 2, choices: ["a", "b", "c"] });
  for (const value of [[], ["a"], ["b", "a"]]) assert.equal(pagePickerProblem(selected, value), null);
  for (const value of ["a", null, ["a", "b", "c"]]) assert.equal(pagePickerProblem(selected, value), "Pick up to 2.");
  assert.equal(pagePickerProblem(selected, ["a", "a"]), "Pick each only once.");
  for (const value of [["absent"], [1], [null], [{}]]) assert.equal(pagePickerProblem(selected, value), "Pick from the list.");
  assert.equal(pagePickerProblem(picker("member", { multiple: true }), [U, R], { members: new Set([U]) }), "That person isn't in this server. Pick another.");
});

test("dates are real calendar dates and datetimes are ISO strings in UTC", () => {
  for (const date of ["2024-02-29", "2026-11-11", "2000-02-29"]) assert.equal(pagePickerProblem(picker("date"), date), null);
  for (const date of ["2026-02-29", "2026-04-31", "1900-02-29", "2026-13-01", "2026-00-01", "2026-1-1", "2026-11-11T00:00:00Z", 0, null]) assert.equal(pagePickerProblem(picker("date"), date), "Pick a date.");
  for (const date of ["2026-11-12T15:00:00.000Z", "2026-11-12T15:00:00Z"]) assert.equal(pagePickerProblem(picker("datetime"), date), null);
  for (const date of ["2026-02-30T15:00:00Z", "2026-11-12T99:00:00Z", "2026-11-12T15:00:00+00:00", "2026-11-12T15:00:00", "2026-11-12", "November 12 2026 Z", null]) assert.equal(pagePickerProblem(picker("datetime"), date), "Pick a date and time.");
});

const message = (of: object): PageNode => ({ t: "Message", p: { of } } as unknown as PageNode);

test("Message paths follow the named fetch and list rows, without reading a Window's own row", () => {
  const pages = [tree([
    message({ data: 0, path: ["welcome"] }), message({ data: 1, path: [] }), message({ lit: "fixed" }),
    { t: "List", p: { of: { data: 0, path: ["rows"] } }, row: { t: "Section", c: [message({ row: ["message"] }),
      { t: "Table", p: { of: { row: ["nested"] } }, row: message({ row: [] }) }] } },
    { t: "Window", row: { t: "Section", c: [message({ row: ["message"] }), message({ data: 0, path: ["details"] })] } },
    { t: "Text", c: [{ data: 0, path: ["ignored"] }] },
  ])];
  const paths = pageMessagePaths(pages, "messages");
  assert.deepEqual(paths, [["welcome"], ["rows", "*", "message"], ["rows", "*", "nested", "*"], ["details"]]);
  const value = { welcome: `<@${U}>`, rows: [{ message: `<@&${R}>`, nested: [`<#${C}>`] }], details: `<@!${U}>`, ignored: "<@300000000000000099>" };
  const ids = pageMentionIds(value, paths);
  assert.deepEqual([...ids.users], [U]); assert.deepEqual([...ids.roles], [R]); assert.deepEqual([...ids.channels], [C]);
  assert.deepEqual(pageMessagePaths(pages, "absent"), []);
  assert.equal(pageMentionIds(value, []).users.size, 0);
});

test("mentions come from rendered message text, with 50 distinct ids of each kind per answer", () => {
  const marks = Array.from({ length: 12 }, (_, i) => String(BigInt(U) + BigInt(i)));
  const at = (i: number) => `<@${marks[i]}>`;
  const value = { content: at(0), embeds: [{ title: at(1), description: at(2), fields: [{ name: at(3), value: at(4) }], footer: { text: at(5) }, author: { name: at(6) } }],
    layout: [{ type: "text", content: at(7) }, { type: "section", text: at(8) }, { type: "container", components: [{ type: "section", text: [at(9), at(10)] }, { type: "container", components: [{ type: "text", content: at(11) }] }] }],
    arbitrary: "<@300000000000000099>", components: [{ label: "<@300000000000000098>" }], url: "<@300000000000000097>" };
  assert.deepEqual(pageMentionIds(value, [[]]).users, new Set(marks));
  const many = Array.from({ length: 70 }, (_, i) => String(BigInt(U) + BigInt(i))).map(id => `<@${id}><@!${id}><@&${id}><#${id}>`).join(" ");
  const ids = pageMentionIds([many, "<@123><#1234567890123456789012>"], [["*"]]);
  for (const set of Object.values(ids)) assert.equal(set.size, 50);
  assert.equal(pageMentionIds("<@123><#1234567890123456789012>@everyone @here", [[]]).users.size, 0);
});

test("a duration is whole milliseconds, within the Field's min and max, and a member may send one", () => {
  const found = pagePickerFields([tree([form("save", [field("wait", "duration", { min: { lit: 1000 }, max: { lit: 60000 } })])])], "save");
  assert.deepEqual(found.map(entry => [entry.name, entry.type, entry.min, entry.maxMs]), [["wait", "duration", 1000, 60000]]);
  assert.equal(found.some(serverPicker), false);
  for (const good of [1000, 60000, 5000]) assert.equal(pagePickerProblem(found[0], good), null);
  for (const bad of [999, 60001, -1, 1500.5, "5000", null, NaN]) assert.equal(pagePickerProblem(found[0], bad), "Enter a length of time.");
  assert.equal(pagePickerProblem(picker("duration"), 0), null);
});

test("a select multiple takes its choices' own values, numbers as numbers", () => {
  const found = pagePickerFields([tree([form("save", [field("levels", "select", { multiple: { lit: true }, choices: { lit: [{ label: "One", value: 1 }, { label: "Two", value: 2 }, { label: "Max", value: "max" }] } })])])], "save");
  assert.deepEqual(found[0].choices, [1, 2, "max"]);
  for (const value of [[1], [2, 1], [1, "max"], []]) assert.equal(pagePickerProblem(found[0], value), null, JSON.stringify(value));
  for (const value of [["1"], [3], [1.5], ["Max"], [null], [true]]) assert.equal(pagePickerProblem(found[0], value), "Pick from the list.", JSON.stringify(value));
  assert.equal(pagePickerProblem(found[0], [1, 1]), "Pick each only once.");
});

test("a duration takes the widest range its forms give, a bound only when every form has one", () => {
  const wait = (extra: object) => form("save", [field("wait", "duration", extra)]);
  const merged = (...forms: PageNode[]) => pagePickerFields([tree(forms)], "save")[0];
  const both = merged(wait({ min: { lit: 5000 }, max: { lit: 60000 } }), wait({ min: { lit: 1000 }, max: { lit: 3600000 } }));
  assert.deepEqual([both.min, both.maxMs], [1000, 3600000]);
  for (const value of [1000, 1_800_000, 3_600_000]) assert.equal(pagePickerProblem(both, value), null, "what either form takes");
  for (const value of [999, 3_600_001]) assert.equal(pagePickerProblem(both, value), "Enter a length of time.");
  const open = merged(wait({ min: { lit: 1000 }, max: { lit: 60000 } }), wait({}));
  assert.deepEqual([open.min, open.maxMs], [undefined, undefined]);
  assert.equal(pagePickerProblem(open, 7_200_000), null);
});

test("what a caller may send comes from the forms they can see; a field only others are offered takes nothing", () => {
  const colors = (values: string[]) => field("colors", "select", { multiple: { lit: true }, choices: { lit: values.map(value => ({ label: value, value })) } });
  const all = [tree([form("save", [colors(["red"]), field("channel", "channel", { channelTypes: { lit: ["text"] } })])]),
    tree([form("save", [colors(["staff"]), field("channel", "channel", { channelTypes: { lit: ["voice"] } }), field("when", "date")])])];
  const fields = offeredFields(all, [all[0]], "save");
  assert.deepEqual(fields.map(entry => [entry.name, entry.choices ?? entry.channelTypes ?? null, entry.offered ?? true]),
    [["colors", ["red"], true], ["channel", ["text"], true], ["when", null, false]]);
  assert.equal(pagePickerProblem(fields[0], ["staff"]), "Pick from the list.");
  assert.equal(pagePickerProblem(fields[0], ["red"]), null);
  assert.equal(pagePickerProblem(fields[1], C, { channels: [{ id: C, kind: "voice" }] }), "That channel isn't in this server. Pick another.");
  for (const value of ["2026-11-12", null]) assert.equal(pagePickerProblem(fields[2], value), "Pick a date.");
  assert.equal(pagePickerProblem({ ...picker("select", { multiple: true }), offered: false }, []), "Pick from the list.", "not even an empty list");
  assert.deepEqual(offeredFields(all, all, "save").map(entry => entry.offered ?? true), [true, true, true]);
});
