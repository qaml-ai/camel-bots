import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePages } from "../src/api/pages.ts";

const page = (title: string, order?: number) =>
  `import { Page, Text } from "@camel/ui";\nexport default (<Page title="${title}" access="member"${order === undefined ? "" : ` order={${order}}`}><Text>${title}</Text></Page>);`;
const ids = (files: Record<string, string>) => {
  const compiled = compilePages(files, {});
  assert.deepEqual(compiled.problems, []);
  return compiled.pages.map(tree => tree.id);
};

test("the list of pages is sorted by order, low first, then by path; a page with no order is last", () => {
  // The files are given out of order on purpose: neither the object's order nor the path decides for a page with an order.
  assert.deepEqual(ids({
    "ui/zebra.tsx": page("Zebra", 10),
    "ui/stats.tsx": page("Stats"),
    "ui/admin.tsx": page("Admin"),
    "ui/moderation.tsx": page("Moderation", 20),
    "ui/cases.tsx": page("Cases", 0),
  }), ["cases", "zebra", "moderation", "admin", "stats"]);
});

test("the same order twice goes by path", () => {
  assert.deepEqual(ids({
    "ui/tickets.tsx": page("Tickets", 10),
    "ui/appeals.tsx": page("Appeals", 10),
    "ui/last.tsx": page("Last", 999),
    "ui/cases.tsx": page("Cases", 10),
    "ui/first.tsx": page("First", 5),
  }), ["first", "appeals", "cases", "tickets", "last"]);
});

test("ui/index.tsx with no order counts as 0: it is first unless another page asks to be", () => {
  // Before a page with no order whose path sorts before it, and before a page with an order above 0.
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/index.tsx": page("Home") }), ["index", "about"]);
  assert.deepEqual(ids({ "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home") }), ["index", "cases"]);
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home") }), ["index", "cases", "about"]);
  // Given an order, index is a page like any other: after a page with a lower one.
  assert.deepEqual(ids({ "ui/about.tsx": page("About"), "ui/cases.tsx": page("Cases", 10), "ui/index.tsx": page("Home", 20) }), ["cases", "index", "about"]);
  // A page with order={0} ties with it, and a tie goes by path: about sorts before index, zebra after it.
  assert.deepEqual(ids({ "ui/index.tsx": page("Home"), "ui/about.tsx": page("About", 0) }), ["about", "index"]);
  assert.deepEqual(ids({ "ui/zebra.tsx": page("Zebra", 0), "ui/index.tsx": page("Home") }), ["index", "zebra"]);
});

test("pages with no order stay by path after ui/index.tsx, and their trees say nothing new", () => {
  const compiled = compilePages({ "ui/stats.tsx": page("Stats"), "ui/index.tsx": page("Home"), "ui/admin.tsx": page("Admin") }, {});
  assert.deepEqual(compiled.pages.map(tree => tree.id), ["index", "admin", "stats"]);
  // Being first is index's place in the list only: nothing is written into its tree for it.
  for (const tree of compiled.pages) {
    assert.equal("order" in tree, false);
    assert.equal("kit" in tree, false);
  }
  // With no ui/index.tsx the pages are by path, as before.
  assert.deepEqual(ids({ "ui/stats.tsx": page("Stats"), "ui/home.tsx": page("Home"), "ui/admin.tsx": page("Admin") }), ["admin", "home", "stats"]);
  // A page with an order carries it at the top, beside its title. The order alone is not kit 2: the tree has no `kit`.
  const ordered = compilePages({ "ui/index.tsx": page("Home", 10) }, {}).pages[0]!;
  assert.equal(ordered.order, 10);
  assert.equal("kit" in ordered, false);
  assert.deepEqual(Object.keys(ordered).slice(0, 5), ["v", "id", "title", "order", "access"]);
});

test("a bot with no pages still gets its generated Settings page, alone", () => {
  assert.deepEqual(ids({ "src/bot.ts": "export default {};" }), ["index"]);
});

test("one page can open first in Discord; each later activity in path order is refused", () => {
  const marked = 'import { Page } from "@camel/ui"; export default <Page title="Bracket" access="member" activity />;';
  const files = { "ui/stats.tsx": page("Stats"), "ui/index.tsx": page("Home"), "ui/bracket.tsx": marked };
  const one = compilePages(files, {});
  assert.deepEqual(one.problems, []);
  assert.deepEqual(one.pages.map(tree => [tree.id, tree.activity]), [["index", undefined], ["bracket", true], ["stats", undefined]]);

  const two = { ...files, "ui/index.tsx": marked };
  const indexProblem = { file: "ui/index.tsx", line: 1, code: "page_activity_twice", part: "Page", prop: "activity",
    message: "Only one page can open first in Discord. Remove `activity` from ui/index.tsx." };
  assert.deepEqual(compilePages(two, {}).problems, [indexProblem]);
  assert.deepEqual(compilePages({ ...two, "ui/stats.tsx": marked }, {}).problems, [indexProblem, {
    file: "ui/stats.tsx", line: 1, code: "page_activity_twice", part: "Page", prop: "activity",
    message: "Only one page can open first in Discord. Remove `activity` from ui/stats.tsx.",
  }]);
});

const asks = (type: string, multiple = false, method = "save", container: "Form" | "Button" = "Form") =>
  `<${container} action={bot.method("${method}")}${container === "Button" ? ' label="Save" confirm="Save settings?"' : ""}><Field name="target" label="Target" type="${type}"${multiple ? " multiple" : ""} /></${container}>`;
const askingPage = (body: string) => `import { Page, Section, List, Window, Text, Form, Button, Field, bot } from "@camel/ui"; export default <Page title="Settings">${body}</Page>;`;
const handler = { access: "guildAdmin" as const, input: { type: "object" as const, properties: {}, additionalProperties: false as const } };
const manifest = { ui: { methods: { save: handler, other: handler }, data: { rows: handler } } };

test("one method field has one type and multiple across pages, Forms, Button windows and row templates", () => {
  const wrappers = [
    (body: string) => body,
    (body: string) => `<List of={bot.data("rows")}>{(row) => <Section>${body}</Section>}</List>`,
    (body: string) => `<List of={bot.data("rows")} opens="row">{(row) => <Text>{row.name}</Text>}</List><Window id="row" title="Row">{(row) => <Section>${body}</Section>}</Window>`,
  ];
  for (const wrap of wrappers) for (const [type, multiple] of [["role", false], ["channel", true], ["text", false]] as const) {
    const result = compilePages({
      "ui/first.tsx": askingPage(asks("channel")),
      "ui/second.tsx": askingPage(wrap(asks(type, multiple, "save", "Button"))),
    }, manifest);
    assert.equal(result.problems.length, 1);
    const found = result.problems[0]!;
    assert.equal(found.file, "ui/second.tsx");
    assert.equal("code" in found && found.code, "field_conflict");
    assert.equal("part" in found && found.part, "Field");
    assert.match(found.message, /ui\/first\.tsx/);
    assert.match(found.message, /ui\/second\.tsx/);
    assert.match(found.message, /bot\.method\("save"\)/);
    assert.match(found.message, /<Field name="target"/);
  }
  const samePage = compilePages({ "ui/one.tsx": askingPage(asks("date") + asks("datetime", false, "save", "Button")) }, manifest);
  assert.equal(samePage.problems.length, 1);
  assert.equal("code" in samePage.problems[0]! && samePage.problems[0].code, "field_conflict");
});

test("consistent fields and separate methods compile without changing page order", () => {
  for (const multiple of [false, true]) {
    const result = compilePages({
      "ui/z.tsx": askingPage(asks("channel", multiple, "save", "Button")),
      "ui/a.tsx": askingPage(asks("channel", multiple) + asks("role", !multiple, "other")),
    }, manifest);
    assert.deepEqual(result.problems, []);
    assert.deepEqual(result.pages.map(page => page.id), ["a", "z"]);
  }
  const otherName = compilePages({ "ui/one.tsx": askingPage(asks("channel") + asks("role").replace('name="target"', 'name="role"')) }, manifest);
  assert.deepEqual(otherName.problems, []);
});

test("compilePages keeps every structured problem and continues with the other pages", () => {
  const result = compilePages({
    "ui/bad.tsx": askingPage('<Text bogus>Bad</Text><Field name="a" label="A" type="text" /><Text colour="red">Bad</Text>'),
    "ui/good.tsx": page("Good"),
    "ui/also-bad.tsx": askingPage('<List of={bot.data("rows")} columns={4}>{(row) => <Text>{row.name}</Text>}</List>'),
  }, manifest);
  assert.deepEqual(result.pages.map(page => page.id), ["good"]);
  assert.deepEqual(result.problems.map(item => [item.file, item.code, item.part, item.prop]), [
    ["ui/also-bad.tsx", "list_columns", "List", "columns"],
    ["ui/bad.tsx", "unknown_prop", "Text", "bogus"],
    ["ui/bad.tsx", "field_parent", "Field", undefined],
    ["ui/bad.tsx", "unknown_prop", "Text", "colour"],
  ]);
});

test("duration has the same type in every ask for one method field", () => {
  const result = compilePages({
    "ui/a.tsx": askingPage(asks("duration")),
    "ui/b.tsx": askingPage(asks("duration", false, "save", "Button")),
  }, { ui: { data: {}, methods: { save: { ...handler, access: "member" } } } });
  assert.deepEqual(result.problems, []);
  assert.ok(result.pages.every(page => page.kit === 3));
  const conflicting = compilePages({
    "ui/a.tsx": askingPage(asks("duration")),
    "ui/b.tsx": askingPage(asks("number")),
  }, manifest);
  assert.equal(conflicting.problems[0]!.code, "field_conflict");
});

test("plain Fields may differ across pages as before kit 3; only checked ones must agree", () => {
  // Kit 1 and 2 bots sending text in one place and a number in another for one method's field keep saving.
  for (const [a, b] of [["text", "number"], ["select", "text"], ["boolean", "number"]] as const) {
    assert.deepEqual(compilePages({ "ui/a.tsx": askingPage(asks(a)), "ui/b.tsx": askingPage(asks(b)) }, manifest).problems, []);
  }
  // A multiple select is checked by the server, so it must agree with every other ask.
  assert.equal(compilePages({ "ui/a.tsx": askingPage(asks("select", true)), "ui/b.tsx": askingPage(asks("select")) }, manifest).problems[0]!.code, "field_conflict");
});

test("an arg can't share its name with a Field the server checks for the same method", () => {
  const row = `<List of={bot.data("rows")}>{(row) => <Button action={bot.method("save")} label="Remove" args={{ target: row.target }} />}</List>`;
  const clash = compilePages({ "ui/a.tsx": askingPage(asks("channel")), "ui/b.tsx": askingPage(row) }, manifest);
  assert.equal(clash.problems.length, 1);
  const found = clash.problems[0]!;
  assert.equal("code" in found && found.code, "field_arg_clash");
  assert.equal(found.file, "ui/b.tsx");
  assert.match(found.message, /bot\.method\("save"\)/);
  assert.match(found.message, /args=\{\{ current_target: row\.target \}\}/);
  // A plain text Field of that name was never checked, so an arg beside it is fine; another method's is too.
  assert.deepEqual(compilePages({ "ui/a.tsx": askingPage(asks("text")), "ui/b.tsx": askingPage(row) }, manifest).problems, []);
  assert.deepEqual(compilePages({ "ui/a.tsx": askingPage(asks("channel", false, "other")), "ui/b.tsx": askingPage(row) }, manifest).problems, []);
});
