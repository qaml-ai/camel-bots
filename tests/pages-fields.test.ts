import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE_EACH, pageNameBudget } from "../src/api/page-paths.ts";
import { pageVisibleArgs, pageFieldValues, offeredFields, pageMessagePaths, pageMentionIds, pagePickerFields, pagePickerProblem, serverPicker, type PagePickerField } from "../src/api/page-fields.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import { PAGE_CUSTOM_EMOJI, pageCustomEmoji, showIfMatches } from "../src/shared/pages/field-values.ts";

const C = "200000000000000001", R = "800000000000000001", U = "300000000000000001";
const field = (name: string, type: string, extra: object = {}): PageNode => ({ t: "Field", p: { name: { lit: name }, type: { lit: type }, ...extra } });
const form = (action: string, c: PageNode[], t: "Form" | "Button" = "Form"): PageNode => ({ t, p: { action: { lit: action } }, c });
const tree = (c: PageNode[]): PageTree => ({ v: 1, id: "index", title: { lit: "Test" }, access: "member", refresh: "off", data: [{ name: "messages", args: {} }, { name: "elsewhere", args: {} }], methods: ["save"], configKeys: [], sourceHash: "test", root: { t: "Page", c } });
const picker = (type: PagePickerField["type"], extra: Partial<PagePickerField> = {}): PagePickerField => ({ name: "picked", type, multiple: false, max: 25, ...extra });

test("showIf shares trimmed text and typed choice matching with hidden-field dropping", () => {
  for (const [value, equals, expected] of [
    [" ban \t", "ban", true], ["ban", "timeout", false], [2, 2, true], [2, "2", false], ["2", 2, false],
    [true, true, true], [false, false, true], [true, 1, false], [undefined, "", false], [null, null, false],
    [[1, 2], ["2", 3], false], [[1, 2], [2, 3], true], [["1", "2"], 2, false],
  ] as const) {
    assert.equal(showIfMatches(value, equals), expected);
    const dependent = field("note", "text", { showIf: { lit: { key: "mode", equals } } });
    const list: PageNode = { t: "FieldList", p: { name: { lit: "rows" } }, c: [dependent] };
    const args = { mode: value, note: "typed", rows: [{ mode: value, note: "typed" }] };
    const kept = pageVisibleArgs([tree([form("save", [dependent, list])])], "save", args);
    assert.deepEqual(kept, { mode: value, ...(expected ? {note:"typed"} : {}), rows: [{mode:value, ...(expected ? {note:"typed"} : {})}] });
    assert.equal(args.note, "typed");
    assert.equal(args.rows[0].note, "typed");
  }
});

test("chips count code points through 100 and cap submitted lists at 500", () => {
  const chips = pagePickerFields([tree([form("save", [field("words", "text", { multiple: {lit:true}, max: {lit:500} })])])], "save")[0];
  for (const count of [60, 100]) assert.equal(pagePickerProblem(chips, ["𝐀".repeat(count)]), null);
  assert.equal(pagePickerProblem(chips, ["𝐀".repeat(101)]), "Enter words of 1 to 100 characters each.");
  const words = Array.from({ length: 500 }, (_, i) => `word${i}`);
  assert.equal(pagePickerProblem(chips, words), null);
  assert.equal(pagePickerProblem(chips, [...words, "last"]), "Pick up to 500.");
});

test("role paths name bare ids, mentions and flat lists within the shared cap", () => {
  const other = String(BigInt(R) + 1n);
  for (const value of [R, `<@&${R}>`, [R], [`<@&${R}>`], [R, `<@&${other}>`]]) {
    const expected = Array.isArray(value) && value.length === 2 ? [R, other] : [R];
    assert.deepEqual([...pageMentionIds(value, [{path:[], format:"role"}]).roles], expected);
  }
  assert.deepEqual([...pageMentionIds([` ${R} `, ` <@&${other}> `, 123456789012345], [{path:[], format:"role"}]).roles], [R, other, "123456789012345"]);
  const invalid = [null, {}, [R], `<@${U}>`, `<#${C}>`, `role <@&${R}>`, "123", Number.MAX_SAFE_INTEGER + 1];
  assert.equal(pageMentionIds(invalid, [{path:[], format:"role"}]).roles.size, 0);
  const roles = Array.from({length:60}, (_,i) => String(BigInt(R) + BigInt(i)));
  const ids = pageMentionIds({ content:`<@&${R}>`, roles:roles.map(id => `<@&${id}>`) }, [[], {path:["roles"],format:"role"}]);
  assert.deepEqual([...ids.roles], roles.slice(0, 50));
});

test("the shared custom emoji pattern and parser agree at name and id bounds", () => {
  for (const animated of ["", "a"]) for (const name of ["ab", "x".repeat(32)]) for (const id of ["1".repeat(15), "1".repeat(21)]) {
    const value = `<${animated}:${name}:${id}>`;
    const match = PAGE_CUSTOM_EMOJI.exec(value);
    assert.deepEqual(match?.slice(1), [name, id]);
    assert.deepEqual(pageCustomEmoji(value), {name, id, animated: animated === "a"});
  }
  for (const value of ["<:a:123456789012345>", `<:${"x".repeat(33)}:123456789012345>`, "<:ab:12345678901234>", `<:ab:${"1".repeat(22)}>`]) {
    assert.equal(PAGE_CUSTOM_EMOJI.test(value), false);
    assert.equal(pageCustomEmoji(value), undefined);
  }
});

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

test("a thread the check found passes only a channel field whose channelTypes names threads", () => {
  const T = "200000000000000009", wrong = "That channel isn't in this server. Pick another.";
  const targets = { channels: [{ id: C, kind: "text" }, { id: T, kind: "thread" }] };
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["text", "thread"] }), T, targets), null);
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["thread"] }), T, targets), null);
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["thread"], multiple: true }), [T], targets), null);
  // No channelTypes: every kind but threads, as before threads were offered.
  assert.equal(pagePickerProblem(picker("channel"), T, targets), wrong);
  assert.equal(pagePickerProblem(picker("channel"), C, targets), null);
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["text"] }), T, targets), wrong);
  assert.equal(pagePickerProblem(picker("channel", { channelTypes: ["thread"] }), C, targets), wrong);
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

test("Message paths follow the named fetch and list rows; unopened Windows contribute no reads", () => {
  const pages = [tree([
    message({ data: 0, path: ["welcome"] }), message({ data: 1, path: [] }), message({ lit: "fixed" }),
    { t: "List", p: { of: { data: 0, path: ["rows"] } }, row: { t: "Section", c: [message({ row: ["message"] }),
      { t: "Table", p: { of: { row: ["nested"] } }, row: message({ row: [] }) }] } },
    { t: "Window", row: { t: "Section", c: [message({ row: ["message"] }), message({ data: 0, path: ["details"] })] } },
    { t: "Text", c: [{ data: 0, path: ["ignored"] }] },
  ])];
  const paths = pageMessagePaths(pages, "messages");
  assert.equal(paths.length, 3);
  const value = { welcome: `<@${U}>`, rows: [{ message: `<@&${R}>`, nested: [`<#${C}>`] }], details: `<@!${U}>`, ignored: "<@300000000000000099>" };
  const ids = pageMentionIds(value, paths);
  assert.deepEqual([...ids.users], [U]); assert.deepEqual([...ids.roles], [R]); assert.deepEqual([...ids.channels], [C]);
  assert.equal(pageMessagePaths(pages, "absent").length, 0);
  assert.equal(pageMentionIds(value, []).users.size, 0);
});

test("mentions come from rendered message text, with 50 distinct ids of each kind per answer", () => {
  const marks = Array.from({ length: 12 }, (_, i) => String(BigInt(U) + BigInt(i)));
  const at = (i: number) => `<@${marks[i]}>`;
  const value = { content: at(0), embeds: [{ title: at(1), description: at(2), fields: [{ name: at(3), value: at(4) }], footer: { text: at(5) }, author: { name: at(6) } }],
    layout: [{ type: "text", content: at(7) }, { type: "section", text: at(8) }, { type: "container", components: [{ type: "section", text: [at(9), at(10)] }, { type: "container", components: [{ type: "text", content: at(11) }] }] }],
    arbitrary: "<@300000000000000099>", components: [{ label: "<@300000000000000098>" }], url: "<@300000000000000097>" };
  assert.deepEqual(pageMentionIds(value, [[]]).users, new Set(marks));
  // 200 ids about 190 characters apart (38,000 in all): the 50th of each kind sits past one token's 6,000 steps, and
  // all of them within 30 tokens' 50,000.
  const many = Array.from({ length: 200 }, (_, i) => String(BigInt(U) + BigInt(i))).map(id => `<@${id}><@!${id}><@&${id}><#${id}> ${"x".repeat(96)}`).join(" ");
  const ids = pageMentionIds([many, "<@123><#1234567890123456789012>"], [[PAGE_EACH]], pageNameBudget(30));
  for (const set of Object.values(ids)) assert.equal(set.size, 50);
  const oneFetch = pageMentionIds([many], [[PAGE_EACH]], pageNameBudget(1));
  for (const kind of ["users", "roles", "channels"] as const) {
    assert.ok(oneFetch[kind].size > 0 && oneFetch[kind].size < 50, "one token stops before all 50 names");
    for (const id of oneFetch[kind]) assert.ok(ids[kind].has(id));
  }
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

test("FieldLists declare their own shape and path-qualified cells, and merge the caller's row offerings", () => {
  const group = (children: PageNode[], extra: object = {}): PageNode => ({ t: "FieldList", p: { name: { lit: "questions" }, ...extra }, c: children });
  const all = [tree([form("save", [group([field("channel", "channel", { channelTypes: { lit: ["text"] } }), field("label", "text")], { min: { lit: 1 }, max: { lit: 2 } })])]),
    tree([form("save", [group([field("channel", "channel", { channelTypes: { lit: ["voice"] } }), field("secret", "date")])])])];
  const fields = offeredFields(all, [all[0]], "save");
  assert.deepEqual(fields.map(f => f.name), ["questions", "questions[].channel", "questions[].label", "questions[].secret"]);
  assert.deepEqual(fields[1].channelTypes, ["text"]);
  assert.equal(fields[3].offered, false);
  assert.equal(pagePickerProblem(fields[0], [{ label: "One", channel: C }]), null);
  for (const bad of [null, {}, "rows", [], [null], [[]], [{ secret: "2026-11-11" }], [{ label: "a" }, {}, {}]]) {
    assert.equal(pagePickerProblem(fields[0], bad), "Enter a list of rows using this form's fields.", JSON.stringify(bad));
  }
  assert.equal(pagePickerProblem(fields[0], undefined), "This page changed. Reload it to save.");
});

test("chips are unique strings of 1 to 100 characters, with a default 25 and at most 500", () => {
  const chips = (max?: number) => pagePickerFields([tree([form("save", [field("words", "text", { multiple: { lit: true }, ...(max === undefined ? {} : { max: { lit: max } }) })])])], "save")[0];
  assert.equal(chips().max, 25); assert.equal(chips(2000).max, 500);
  for (const value of [[], ["a", "b"], ["x".repeat(100)]]) assert.equal(pagePickerProblem(chips(), value), null);
  assert.equal(pagePickerProblem(chips(), "old tab"), "This page changed. Reload it to save.");
  for (const value of [[""], ["x".repeat(101)], [1], [null], [{}]]) assert.equal(pagePickerProblem(chips(), value), "Enter words of 1 to 100 characters each.");
  assert.equal(pagePickerProblem(chips(), ["a", "a"]), "Pick each only once.");
  assert.equal(pagePickerProblem(chips(1), ["a", "b"]), "Pick up to 1.");
});

test("Switches register their default or named boolean, and reorder registers unique row ids", () => {
  const fields = pagePickerFields([tree([{ t: "Switch", p: { action: { lit: "save" } } },
    { t: "Switch", p: { action: { lit: "save" }, name: { lit: "enabled" } } },
    { t: "List", p: { reorder: { lit: "save" } } }])], "save");
  assert.deepEqual(fields.map(f => [f.name, f.type]), [["on", "boolean"], ["enabled", "boolean"], ["ids", "reorder"]]);
  for (const value of [true, false]) assert.equal(pagePickerProblem(fields[0], value), null);
  for (const value of [0, 1, "true", null, []]) assert.equal(pagePickerProblem(fields[0], value), "Choose on or off.");
  for (const value of [[], ["a", 1, "1"], Array.from({ length: 200 }, (_, i) => i)]) assert.equal(pagePickerProblem(fields[2], value), null);
  for (const value of [undefined, "a", ["a", "a"], [null], [true], [{}], [NaN], Array.from({ length: 201 }, (_, i) => i)]) assert.equal(pagePickerProblem(fields[2], value), "Send up to 200 different row ids.");
});

test("color, time and emoji check exact shapes, and custom emojis belong to the supplied server", () => {
  for (const value of [0, 0xffffff, 0x123456, "#123456", "123456", "0"]) assert.equal(pagePickerProblem(picker("color"), value), null);
  for (const value of ["#123", "16777216", -1, 0x1000000, 0.5, NaN, null]) assert.equal(pagePickerProblem(picker("color"), value), "Pick a colour.");
  for (const value of ["00:00", "23:59", "12:30"]) assert.equal(pagePickerProblem(picker("time"), value), null);
  for (const value of ["24:00", "12:60", "1:30", "12:30\n", "12:30:00", 1230, null]) assert.equal(pagePickerProblem(picker("time"), value), "Pick a time.");
  for (const value of ["🇺🇸", "1️⃣", "👍🏿", "🙂", "❤️", "👨‍👩‍👧‍👦", "👩🏽‍💻", `<:party:${R}>`, `<a:party:${R}>`]) assert.equal(pagePickerProblem(picker("emoji"), value, { emojis: [{ id: R, name: "party", animated: value.startsWith("<a:") }] }), null, value);
  for (const value of ["", "hello", "a🙂", "🙂🙂", "🙂\n", "🙂".repeat(33), `<:party:${U}>`, `<:party:${R}>\n`, "<:party:123>", 1, null]) assert.equal(pagePickerProblem(picker("emoji"), value, { emojis: [{ id: R, name: "party" }] }), "Pick an emoji from the list.", String(value));
});

test("nonliteral multiple choices relax membership only, never shape or caller pruning", () => {
  const choices = (prop: object) => tree([form("save", [field("pick", "select", { multiple: { lit: true }, max: { lit: 2 }, choices: prop })])]);
  const fixed = choices({ lit: [{ label: "One", value: 1 }] });
  for (const prop of [{ data: 0, path: ["choices"] }, { config: "choices" }, { row: ["choices"] }]) {
    const dynamic = choices(prop);
    const mixed = pagePickerFields([fixed, dynamic], "save")[0];
    assert.equal(mixed.choices, undefined);
    assert.equal(pagePickerProblem(mixed, ["anything", 2]), null);
    for (const value of [[true], [null], [{}], [NaN]]) assert.equal(pagePickerProblem(mixed, value), "Pick from the list.");
    assert.equal(pagePickerProblem(mixed, [1, 1]), "Pick each only once.");
    assert.equal(pagePickerProblem(mixed, [1, 2, 3]), "Pick up to 2.");
    assert.equal(pagePickerProblem(offeredFields([fixed, dynamic], [fixed], "save")[0], [2]), "Pick from the list.");
  }
});

test("hidden fields are dropped only when every pruned offering hides them, without changing the original args", () => {
  const hidden = field("channel", "channel", { showIf: { lit: { key: "action", equals: ["post", "announce"] } } });
  const rows: PageNode = { t: "FieldList", p: { name: { lit: "questions" } }, c: [field("action", "select"), hidden] };
  const pages = [tree([form("save", [field("action", "text"), hidden, rows])])];
  const args = { action: "none", channel: "invalid", questions: [{ action: "none", channel: "another server" }, { action: ["post"], channel: C }] };
  const before = structuredClone(args);
  const visible = pageVisibleArgs(pages, "save", args);
  assert.deepEqual(visible, { action: "none", questions: [{ action: "none" }, { action: ["post"], channel: C }] });
  assert.deepEqual(args, before);
  assert.deepEqual(pageFieldValues(pagePickerFields(pages, "save"), visible).map(({ field }) => field.name), ["questions", "action", "questions.0.action", "questions.1.action", "questions.1.channel"]);
  assert.equal(pageVisibleArgs(pages, "save", { channel: C }).channel, undefined, "a missing controller is not a default");
  assert.equal(pageVisibleArgs([tree([form("save", [field("channel", "channel")])])], "save", args).channel, "invalid");
  assert.equal(pageVisibleArgs([...pages, tree([form("save", [field("channel", "channel")])])], "save", args).channel, "invalid", "one unconditional offering keeps the check");
  assert.equal(pageVisibleArgs(pages, "other", args).channel, "invalid", "no offering is not proof of being hidden");
  const boolean = [tree([form("save", [field("enabled", "boolean"), field("secret", "text", { showIf: { lit: { key: "enabled", equals: false } } })])])];
  assert.deepEqual(pageVisibleArgs(boolean, "save", { enabled: true, secret: "drop" }), { enabled: true });
  assert.deepEqual(pageVisibleArgs(boolean, "save", { enabled: false, secret: "keep" }), { enabled: false, secret: "keep" });
});

test("markdown and role mentions follow Text, columns, nested lists and a Window's opening rows", () => {
  const text = (format: "markdown" | "role", value: object): PageNode => ({ t: "Text", p: { format: { lit: format } }, c: [value] } as PageNode);
  const pages = [tree([
    text("markdown", { data: 0, path: ["words"] }), text("role", { data: 0, path: ["role"] }),
    text("markdown", { lit: `<@${U}>` }), text("role", { data: 1, path: ["role"] }),
    { t: "Table", p: { of: { data: 0, path: ["rows"] }, opens: { lit: "detail" }, columns: { lit: [{ key: "description", label: "Words", format: "markdown" }, { key: "access.role", label: "Role", format: "role" }] } } },
    { t: "Window", p: { id: { lit: "detail" } }, row: { t: "Section", c: [text("markdown", { row: ["body"] }), text("role", { row: ["moreRole"] })] } },
  ])];
  const extraRole = "800000000000000002", extraUser = "300000000000000002";
  const value = { words: `<@${U}>`, role: R, rows: [{ description: `<#${C}>`, access: { role: R }, body: `<@${extraUser}>`, moreRole: extraRole }] };
  const ids = pageMentionIds(value, pageMessagePaths(pages, "messages"));
  assert.deepEqual(ids, { users: new Set([U, extraUser]), roles: new Set([R, extraRole]), channels: new Set([C]) });
  assert.equal(pageMentionIds({ words: { content: `<@${U}>` } }, pageMessagePaths(pages, "messages")).users.size, 0, "markdown does not read arbitrary message objects");
  const many = Array.from({ length: 60 }, (_, i) => ({ role: String(BigInt(R) + BigInt(i)) }));
  assert.equal(pageMentionIds(many, [{ path: [PAGE_EACH, "role"], format: "role" }]).roles.size, 50);
});

test("a boolean Field offers the argument that a Switch on another page makes checked", () => {
  const admin = { ...tree([{ t: "Switch", p: { action: { lit: "save" }, name: { lit: "on" } } }]), access: "guildAdmin" as const };
  const member = tree([form("save", [field("on", "boolean")])]);
  const fields = offeredFields([admin, member], [member], "save");
  assert.equal(fields.length, 1);
  for (const value of [true, false]) assert.equal(pagePickerProblem(fields[0], value), null);
  assert.equal(pagePickerProblem(fields[0], "true"), "Choose on or off.");
});

test("markdown and role columns name values at numbered path segments as the renderer does", () => {
  const pages = [tree([{ t: "Table", p: { of: { data: 0, path: ["rows"] }, columns: { lit: [
    { key: "roles.0", label: "Role", format: "role" }, { key: "words.0", label: "Words", format: "markdown" },
  ] } } }])];
  assert.deepEqual(pageMentionIds({ rows: [{ roles: [R], words: [`<@${U}> <#${C}>`] }] }, pageMessagePaths(pages, "messages")),
    { users: new Set([U]), roles: new Set([R]), channels: new Set([C]) });
});

test("channel paths include Text, columns, nested lists and every Window opener", () => {
  const text = (value: object): PageNode => ({ t: "Text", p: { format: { lit: "channel" } }, c: [value] } as PageNode);
  const page = tree([
    text({ data: 0, path: ["channel"] }), text({ data: 0, path: ["channel"] }),
    text({ lit: C }), text({ data: 1, path: ["other"] }),
    { t: "Table", p: { of: { data: 0, path: ["rows"] }, opens: { lit: "detail" }, columns: { lit: [{ key: "channels.0", label: "Channel", format: "channel" }] } } },
    { t: "List", p: { of: { data: 0, path: ["rows"] } }, row: { t: "List", p: { of: { row: ["nested"] } }, row: text({ row: ["channel"] }) } },
    { t: "Window", p: { id: { lit: "detail" } }, row: text({ row: ["moreChannels"] }) },
  ]);
  const pages = [page, structuredClone(page)];
  const paths = pageMessagePaths(pages, "messages");
  assert.equal(paths.length, 4, "identical data name, format and path fields walk once across pages");
  const channels = Array.from({ length: 4 }, (_, i) => String(BigInt(C) + BigInt(i)));
  const value = { channel: channels[0], rows: [{ channels: [`<#${channels[1]}>`], nested: [{ channel: channels[2] }], moreChannels: [channels[0], `<#${channels[3]}>`] }] };
  assert.deepEqual(pageMentionIds(value, paths), { users: new Set(), roles: new Set(), channels: new Set([channels[0], channels[1], channels[3], channels[2]]) });
});

test("channel format reads only ids and channel mentions, sharing the existing 50-channel cap", () => {
  const paths = [{ path: ["channel"], format: "channel" as const }, { path: ["words"], format: "markdown" as const }];
  for (const channel of [C, `<#${C}>`, ` <#${C}> `, [C, `<#${C}>`]]) {
    assert.deepEqual(pageMentionIds({ channel }, paths), { users: new Set(), roles: new Set(), channels: new Set([C]) });
  }
  for (const channel of [null, true, {}, { content: `<#${C}>` }, [[C]], `<@${C}>`, `<@&${C}>`, `hello <#${C}>`, "123", "1".repeat(22), Number(C)]) {
    assert.deepEqual(pageMentionIds({ channel }, paths).channels, new Set(), JSON.stringify(channel));
  }
  const channels = Array.from({ length: 60 }, (_, i) => String(BigInt(C) + BigInt(i)));
  const words = channels.slice(0, 20).map(id => `<#${id}>`).join(" ");
  assert.deepEqual(pageMentionIds({ words, channel: channels.slice(10).map(id => `<#${id}>`) }, paths).channels, new Set(channels.slice(10)));
  let reads = 0;
  const shared = [{ path: ["channel"], format: "channel" as const }, { path: ["channel"], format: "markdown" as const }];
  assert.deepEqual(pageMentionIds({ get channel() { reads++; return `<#${C}>`; } }, shared).channels, new Set([C]));
  assert.equal(reads, 2, "each flat path follows its own fields");
});

test("lookalike literal and row field names keep independent checks, offerings and hidden conditions", () => {
  const list: PageNode = { t: "FieldList", p: { name: { lit: "questions" } }, c: [field("channel", "channel", { showIf: { lit: { key: "action", equals: "post" } } })] };
  const rows = tree([form("save", [list])]);
  const literal = tree([form("save", [field("questions[].channel", "channel")])]);
  const fields = offeredFields([rows, literal], [literal], "save");
  assert.deepEqual(fields.map(f => [f.name, f.list, f.offered]), [["questions", undefined, false], ["questions[].channel", "questions", false], ["questions[].channel", undefined, undefined]]);
  const args = { "questions[].channel": C, questions: [{ action: "none", channel: R }] };
  assert.deepEqual(pageVisibleArgs([rows, literal], "save", args), { "questions[].channel": C, questions: [{ action: "none" }] });
  assert.equal(pageFieldValues(pagePickerFields([rows, literal], "save"), args).length, 3);
});

test("a Submit offers the Form's checked fields and hidden-field rules, regardless of child order", () => {
  const submit: PageNode = { t: "Submit", p: { action: { lit: "post" }, label: { lit: "Post" } } };
  const channel = field("channel", "channel", { showIf: { lit: { key: "on", equals: true } } });
  const list: PageNode = { t: "FieldList", p: { name: { lit: "questions" } }, c: [field("on", "boolean"), channel, field("color", "color")] };
  for (const before of [false, true]) {
    const children = [field("on", "boolean"), channel, field("color", "color"), list];
    const pages = [tree([form("save", before ? [submit, ...children] : [...children, submit])])];
    assert.deepEqual(pagePickerFields(pages, "post"), pagePickerFields(pages, "save"));
    const args = { on: false, channel: C, color: 1, questions: [{ on: false, channel: C, color: 2 }] };
    assert.deepEqual(pageVisibleArgs(pages, "post", args), { on: false, color: 1, questions: [{ on: false, color: 2 }] });
    const unavailable = [tree([form("save", children)])];
    assert.ok(offeredFields(pages, unavailable, "post").every(field => field.offered === false));
  }
});
