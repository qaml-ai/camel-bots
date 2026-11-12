import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePage, type PageContext } from "../src/shared/pages/compile.ts";
import { compilePages } from "../src/api/pages.ts";
import { PAGE_KIT, formActions, isPageNode, prunePage, type PageNode } from "../src/shared/pages/tree.ts";
import type { BotManifest } from "../src/types.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pages/kit5/${name}.tsx.txt`, import.meta.url), "utf8");
const page = (body: string) => `import { Page, Section, Text, List, Table, Window, Form, Field, FieldList, Submit, Button, bot, config } from "@camel/ui"; export default <Page title="Test">${body}</Page>;`;
const submit = '<Submit action={bot.method("post")} label="Save and post" />';
const fields = '<Field name="color" label="Colour" type="color" /><FieldList name="questions" label="Questions"><Field name="label" label="Label" type="text" /></FieldList>';
const form = (body = fields + submit, props = '') => `<Form action={bot.method("save")} ${props}>${body}</Form>`;
const parts = (node: PageNode): PageNode[] => [node, ...(node.c ?? []).filter(isPageNode).flatMap(parts), ...(node.row ? parts(node.row) : [])];
function compiled(source: string, context: PageContext = {}) {
  const result = compilePage("ui/index.tsx", source, context);
  assert.ok(result.ok, JSON.stringify(result));
  return result;
}
const manifest: BotManifest = { ui: { data: {}, methods: { save: { access: "guildAdmin", input: { type: "object" } }, post: { access: "guildAdmin", input: { type: "object" } } } } };

test("Submit writes literal props in source order and keeps the highest kit", () => {
  assert.equal(PAGE_KIT, 5);
  const result = compiled(fixture("submits"));
  assert.equal(result.tree.kit, 5);
  const formNode = parts(result.tree.root).find(node => node.t === "Form")!;
  assert.deepEqual(formActions(formNode), ["save", "post", "test"]);
  assert.deepEqual((formNode.c ?? []).filter(isPageNode).filter(node => node.t === "Submit"), [
    { t: "Submit", p: { action: { lit: "post" }, label: { lit: "Save and post" }, confirm: { lit: "Save and post these changes?" } } },
    { t: "Submit", p: { action: { lit: "test" }, label: { lit: "Send me a test" }, keep: { lit: true } } },
  ]);
  assert.deepEqual(result.tree.methods, ["save", "post", "test"]);
  assert.equal(compiled(page(form(submit + fields))).tree.kit, 5);
  for (const label of ["A", "x".repeat(40)]) assert.ok(compiled(page(form(submit.replace("Save and post", label)))).ok);
  assert.equal(compiled(fixture("kit4-only")).tree.kit, 4);
  assert.equal(compiled(fixture("submit-window")).tree.kit, 5);
});

test("each Submit records the Form's fields, arguments and kind of caller", () => {
  const result = compiled(fixture("submits"));
  for (const method of ["save", "post", "test"]) {
    assert.deepEqual(result.methodFields.filter(field => field.method === method).map(({ name, type }) => [name, type]), [
      ["channel", "channel"], ["color", "color"], ["roles", "FieldList"], ["roles[].role", "role"],
    ]);
    assert.deepEqual(result.methodArgs.filter(arg => arg.method === method).map(({ name, overwritten }) => [name, overwritten]), [["id", undefined], ["color", true]]);
    assert.deepEqual(result.methodCallers.filter(caller => caller.method === method).map(({ part, lists, reorder }) => ({ part, lists, reorder })), [{ part: "Form", lists: ["roles"], reorder: false }]);
  }
});

test("every kit 5 refusal names a part and tells the builder what to write", () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/pages/kit5/refusals.json", import.meta.url), "utf8")) as Record<string, { code: string; part: string; context?: PageContext }>;
  for (const [name, expected] of Object.entries(cases)) {
    const result = compilePage("ui/index.tsx", fixture(name), expected.context);
    assert.equal(result.ok, false, name);
    if (result.ok) continue;
    const found = result.problems.find(problem => problem.code === expected.code);
    assert.ok(found, `${name}: ${JSON.stringify(result.problems)}`);
    assert.equal(found.part, expected.part, name);
    assert.ok(found.message.endsWith("."), found.message);
    assert.match(found.message, /Write|write|Give|Keep|Move|Put|<Submit/);
    assert.doesNotMatch(found.message, /\w: [A-Z]/);
  }
});

test("a member Submit refuses every kind of picker, before or after it, including list cells", () => {
  for (const type of ["channel", "role", "member"]) for (const inList of [false, true]) for (const before of [false, true]) {
    const field = `<Field name="target" label="Target" type="${type}" />`;
    const body = inList ? `<FieldList name="targets" label="Targets">${field}</FieldList>` : field;
    const result = compilePage("ui/index.tsx", page(form(before ? submit + body : body + submit)), { methods: { save: { access: "guildAdmin" }, post: { access: "member" } } });
    assert.ok(!result.ok);
    assert.ok(result.problems.some(problem => problem.code === "picker_access" && problem.part === "Field"));
  }
});

test("a Submit satisfies the one-kind-of-caller rule, while another Button or listless Form does not", () => {
  assert.deepEqual(compilePages({ "ui/index.tsx": page(form()) }, manifest).problems, []);
  for (const extra of ['<Button action={bot.method("post")} label="Post" />', '<Form action={bot.method("post")} />']) {
    const result = compilePages({ "ui/index.tsx": page(form()), "ui/other.tsx": page(extra) }, manifest);
    assert.ok(result.problems.some(problem => problem.code === "method_callers" && problem.file === "ui/other.tsx"));
  }
  const matching = form(fields).replace('bot.method("save")', 'bot.method("post")');
  assert.deepEqual(compilePages({ "ui/index.tsx": page(form()), "ui/other.tsx": page(matching) }, manifest).problems, []);
});

test("cross-page field and argument checks include the second action", () => {
  const check = (other: string) => compilePages({ "ui/index.tsx": page(form()), "ui/other.tsx": page(other) }, manifest).problems.map(problem => problem.code);
  assert.ok(check('<Form action={bot.method("post")}><Field name="color" label="Colour" type="text" /></Form>').includes("field_conflict"));
  assert.ok(check('<Button action={bot.method("post")} label="Post" args={{ color: 3 }} />').includes("field_arg_clash"));
  assert.deepEqual(compilePages({ "ui/index.tsx": page(form(fields + submit, 'args={{ color: 3 }}')) }, manifest).problems, []);
  const hidden = '<Field name="on" label="On" type="boolean" /><Field name="note" label="Note" type="text" showIf={{ key: "on", equals: true }} />';
  const result = compilePages({ "ui/index.tsx": page(form(hidden + submit)), "ui/other.tsx": page('<Button action={bot.method("post")} label="Post" args={{ note: "old" }} />') }, manifest);
  assert.ok(result.problems.some(problem => problem.code === "show_if_arg"));
});

test("pruning drops an unavailable Submit, drops all of an unavailable Form and preserves opensOver", () => {
  const tree = compiled(fixture("submits").replace('title="Kit 5"', 'title="Kit 5" access="guildAdmin"')).tree;
  const viewer = prunePage(tree, "guildAdmin", { methods: { save: "guildAdmin", post: "owner", test: "guildAdmin" } })!;
  assert.deepEqual(parts(viewer.root).filter(node => node.t === "Submit").map(node => node.p!.action), [{ lit: "test" }]);
  const hidden = prunePage(tree, "guildAdmin", { methods: { save: "owner", post: "guildAdmin", test: "guildAdmin" } });
  assert.ok(!hidden || !parts(hidden.root).some(node => node.t === "Form" || node.t === "Submit"));
  const inner = compiled(fixture("inner-list")).tree;
  const pruned = prunePage(inner, "owner")!;
  assert.deepEqual(parts(pruned.root).find(node => node.p?.opensOver)?.p?.opensOver, { lit: "category" });
});

test("List and Table openers in Windows write opensOver and retain the outer row in reorder args", () => {
  for (const name of ["inner-list", "inner-table"]) {
    const tree = compiled(fixture(name)).tree;
    const openers = parts(tree.root).filter(node => node.p?.opens || node.p?.opensOver);
    assert.deepEqual(openers[0]!.p!.opens, { lit: "panel" });
    assert.equal(openers[0]!.p!.opensOver, undefined);
    assert.deepEqual(openers[1]!.p!.opensOver, { lit: "category" });
    assert.equal(openers[1]!.p!.opens, undefined);
    if (name === "inner-list") assert.deepEqual(openers[1]!.p!.reorderArgs, { args: { panel: { row: ["id"] } } });
    assert.equal(tree.kit, 5);
  }
});

test("inner Window row reads are checked against each inner opener, with the outer row out of scope", () => {
  const source = fixture("inner-list");
  const result = compilePage("ui/index.tsx", source, { data: {
    panels: { output: { type: "array", items: { type: "object", properties: { id: {}, name: {} } } } },
    categories: { input: { type: "object" }, output: { type: "array", items: { type: "object", properties: { id: {} } } } },
    category: { input: { type: "object" } },
  } });
  assert.ok(!result.ok);
  assert.ok(result.problems.some(problem => problem.code === "window_field" && problem.message.includes('"category"') && problem.message.includes('"categories"')));
  const scope = compilePage("ui/index.tsx", source.replace('args={{ id: c.id }}', 'args={{ id: row.id }}'));
  assert.ok(!scope.ok);
  assert.ok(scope.problems.some(problem => problem.code === "compute"), JSON.stringify(scope));
  const both = source.replace('<Window id="category"', '<List of={bot.data("allCategories")} opens="category">{(c) => <Text>{c.name}</Text>}</List><Window id="category"');
  assert.ok(compiled(both).ok);
});
