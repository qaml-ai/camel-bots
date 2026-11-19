import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePage, type PageContext } from "../src/shared/pages/compile.ts";
import { compilePages } from "../src/api/pages.ts";
import { PAGE_KIT, formActions, livePartFetches, isPageNode, prunePage, type PageNode } from "../src/shared/pages/tree.ts";
import type { BotManifest } from "../src/types.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/pages/kit5/${name}.tsx.txt`, import.meta.url), "utf8");
const page = (body: string) => `import { Page, Section, Text, Stat, Tag, Message, Modal, Switch, List, Table, Window, Form, Field, FieldList, Submit, Button, bot, config } from "@camel/ui"; export default <Page title="Test">${body}</Page>;`;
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
    assert.match(found.message, /Write|write|Give|Keep|Move|Put|Add|<Submit/);
    assert.doesNotMatch(found.message, /\w: [A-Z]/);
  }
});

test("a member Submit refuses every kind of picker, before or after it, including list cells", () => {
  for (const type of ["channel", "role", "member", "picture"]) for (const inList of [false, true]) for (const before of [false, true]) {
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

test("shown zones use existing value shapes and never add an unrelated fetch", () => {
  const shown = compiled(fixture("shown-zones")).tree;
  const table = parts(shown.root).find(node => node.t === "Table")!;
  assert.deepEqual(table.p!.columnZones, { args: { 0: { lit: "UTC" }, 1: { config: "zone" }, 2: { data: 1, path: ["tz"] } } });
  assert.deepEqual(table.p!.columns, { lit: [
    { key: "at", label: "When", format: "date" }, { key: "at", label: "Local", format: "datetime" }, { key: "at", label: "Server", format: "relative" },
  ] });
  assert.deepEqual(shown.configKeys, ["zone"]);
  assert.equal(shown.data.length, 2);
  for (const name of ["data-zones", "row-zones"]) assert.equal(compiled(fixture(name)).tree.kit, 5);
  // A dynamic string is checked for its schema path, never for an IANA value at compile time.
  const dynamic = compiled(fixture("data-zones"), { data: { server: { output: { type: "object", properties: { at: { type: "string" }, tz: { type: "string", enum: ["not a zone"] } } } } } });
  assert.equal(dynamic.tree.data.length, 1);
  const attrs = ['of={bot.data("events").rows}', 'columns={[{key:"at",label:"When",format:"datetime",zone:bot.data("events").tz}]}'];
  for (const controlled of ["", "paged", 'search="Find"']) for (const order of [attrs, [...attrs].reverse()]) {
    const tree = compiled(page(`<Table ${order.join(" ")} ${controlled} />`)).tree;
    assert.equal(tree.data.length, 1);
    const part = parts(tree.root).find(node => node.t === "Table")!;
    assert.deepEqual(part.p!.columnZones, { args: { 0: { data: 0, path: ["tz"] } } });
  }
  const hidden = prunePage({ ...shown, access: "member" }, "member", { data: { server: "owner", events: "member" } })!;
  assert.deepEqual(parts(hidden.root).find(node => node.t === "Table")!.p!.columnZones, { args: { 0: {lit:"UTC"}, 1: {config:"zone"}, 2: {data:0,path:["tz"]} } });
});

test("Field zones share their Form's existing field reads in either order", () => {
  const zone = '<Field name="at" label="When" type="datetime" zone={bot.data("server").tz} />';
  const other = '<Field name="name" label="Name" type="text" default={bot.data("server").name} />';
  for (const body of [zone + other, other + zone, `<FieldList name="items" label="Items">${zone}</FieldList>` + other]) {
    const tree = compiled(page(form(body))).tree;
    assert.equal(tree.data.length, 1);
    assert.equal(tree.kit, 5);
  }
  for (const read of ['<Text live>{bot.data("server").name}</Text>', '<Field name="at" label="When" type="datetime" zone={bot.data("server").tz} />']) {
    const result = compilePage("ui/index.tsx", page(form(zone + read)));
    assert.ok(!result.ok && result.problems.some(problem => problem.code === "field_zone_fetch"));
  }
});

test("disabled negation writes disabledUnless and plain disabled keeps its old bytes", () => {
  const tree = compiled(fixture("disabled-unless")).tree;
  for (const node of parts(tree.root).filter(node => node.t === "Button" || node.t === "Switch")) {
    assert.deepEqual(node.p!.disabledUnless, { row: ["enabled"] });
    assert.equal(node.p!.disabled, undefined);
  }
  const plain = compiled(fixture("disabled-unless").replaceAll("!row.enabled", "row.enabled")).tree;
  assert.equal(plain.kit, 4);
  for (const node of parts(plain.root).filter(node => node.t === "Button" || node.t === "Switch")) {
    assert.deepEqual(node.p!.disabled, { row: ["enabled"] });
    assert.equal(node.p!.disabledUnless, undefined);
  }
});

test("highlight names schema-checked row fields for both lists and tables", () => {
  const tree = compiled(fixture("highlight"), { data: { rows: { output: { type: "array", items: { type: "object", properties: { name: { type: "string" }, isMe: {type:"boolean"}, flags: { type: "object", properties: { isMe: {type:"boolean"} } } } } } } } }).tree;
  assert.deepEqual(parts(tree.root).filter(node => node.p?.highlight).map(node => node.p!.highlight), [{lit:"isMe"},{lit:"flags.isMe"}]);
  for (const component of ["List", "Table"]) {
    const body = component === "List" ? '<List of={bot.data("rows")} highlight="missing">{(row) => <Text>{row.name}</Text>}</List>' : '<Table of={bot.data("rows")} highlight="missing" columns={[{key:"name",label:"Name"}]} />';
    const result = compilePage("ui/index.tsx", page(body), { data: { rows: { output: {type:"array",items:{type:"object",properties:{name:{type:"string"}}}} } } });
    assert.ok(!result.ok && result.problems.some(problem => problem.code === "unknown_field" && problem.part === component));
  }
});

test("live parts share two private fetches, receive Form defaults and remain separate between Forms", () => {
  const tree = compiled(fixture("live-parts")).tree;
  assert.deepEqual(tree.data, [{name:"preview",args:{}},{name:"preview",args:{on:{lit:true}}},{name:"dialog",args:{on:{lit:true}}}]);
  assert.deepEqual(prunePage(tree, "owner")!.data, tree.data);
  for (const name of ["live-show-if", "live-modal", "form-text", "modal"]) assert.equal(compiled(fixture(name)).tree.kit, 5);
  const body = '<Field name="text" label="Text" type="text" default="Hello" /><Text live>{bot.data("preview").answer}</Text><Tag live text={bot.data("preview").label} tone={bot.data("other").tone} />';
  const twice = compiled(page(form(body) + form(body.replace('default="Hello"', 'default="Bye"')))).tree;
  assert.deepEqual(twice.data.map(fetch => fetch.args), [{text:{lit:"Hello"}},{text:{lit:"Hello"}},{text:{lit:"Bye"}},{text:{lit:"Bye"}}]);
  for (const child of ['<Text live>{bot.data("preview",{text:"own"}).answer}</Text>', '<Tag live text={bot.data("preview").label} tone={bot.data("other",{text:"own"}).tone} />']) {
    const result = compilePage("ui/index.tsx", page(form('<Field name="text" label="Text" type="text" />' + child)));
    assert.ok(!result.ok && result.problems.some(problem => problem.code === "live_arg_clash"));
  }
  const invalid = compilePage("ui/index.tsx", page(form(body)), { data: { preview: { input: {type:"object",properties:{text:{type:"string"}}} }, other: { input: {type:"object",properties:{text:{type:"integer"}}} } } });
  assert.ok(!invalid.ok && invalid.problems.some(problem => problem.code === "live_defaults" && problem.part === "Tag"));
});

test("only live words, Tag tone and Text zone use the Form's private fetches", async () => {
  const { pageLiveMethods } = await import("../src/api/page-fields.ts");
  for (const condition of ["when", "unless"]) for (const display of [
    '<Message live of={bot.data("preview")} time={bot.data("clock").at} CONDITION />',
    '<Modal live of={bot.data("preview")} CONDITION />',
    '<Tag live text={bot.data("preview").label} tone={bot.data("tone").value} CONDITION />',
    '<Text live format="datetime" zone={bot.data("preview").tz} CONDITION>{bot.data("preview").at}</Text>',
  ]) {
    const tree = compiled(page(form('<Field name="text" label="Text" type="text" default="Hello" />' + display.replace("CONDITION", `${condition}={bot.data("guard").visible}`)))).tree;
    const part = parts(tree.root).find(node => node.p?.live)!;
    const live = livePartFetches(part);
    assert.deepEqual([...live].map(index => tree.data[index]!.name).sort(), part.t === "Tag" ? ["preview", "tone"] : ["preview"]);
    for (const fetch of tree.data) {
      const words = fetch.name === "preview" || fetch.name === "tone";
      assert.deepEqual(fetch.args, words ? {text:{lit:"Hello"}} : {});
      assert.deepEqual(pageLiveMethods([tree], fetch.name), words ? ["save"] : []);
    }
    assert.deepEqual(prunePage(tree, "owner")!.data, tree.data);
  }
  // The same data name in words and conditions still needs separate fetches, in either prop order.
  for (const attrs of ['live when={bot.data("preview").visible}', 'when={bot.data("preview").visible} live']) {
    const tree = compiled(page(form(`<Text ${attrs}>{bot.data("preview").answer}</Text>`))).tree;
    assert.equal(tree.data.length, 2);
    const text = parts(tree.root).find(node => node.t === "Text")!;
    assert.deepEqual([...livePartFetches(text)], [1]);
    assert.deepEqual(text.p!.when, {data:0,path:["visible"]});
  }
  const conditionOnly = compilePage("ui/index.tsx", page(form('<Text live when={bot.data("guard").visible}>Fixed words</Text>')));
  assert.ok(!conditionOnly.ok && conditionOnly.problems.some(problem => problem.code === "live_data"));
});

test("a hidden Submit never blocks a manager's or member's checked live preview", async () => {
  const { pageLiveMethods, offeredFields, pageFieldValues, pagePickerProblem, pageBoundedArgs } = await import("../src/api/page-fields.ts");
  for (const level of ["guildAdmin", "member"] as const) for (const display of [
    '<Message live of={bot.data("preview")} />', '<Modal live of={bot.data("preview")} />',
    '<Text live>{bot.data("preview").answer}</Text>', '<Tag live text={bot.data("preview").label} />',
  ]) {
    const tree = {...compiled(page(form(fields + display + submit))).tree, access: level};
    const visible = prunePage(tree, level, {data:{preview:level},methods:{save:level,post:"owner"}})!;
    assert.ok(!parts(visible.root).some(node => node.t === "Submit"));
    const methods = pageLiveMethods([tree], "preview");
    assert.deepEqual(methods, ["save"]);
    for (const method of methods) {
      const checks = offeredFields([tree], [visible], method), args = {color:123,questions:[{label:"Hello"}]};
      assert.equal(pageBoundedArgs(checks, args), null);
      for (const {field,value} of pageFieldValues(checks, args)) assert.equal(pagePickerProblem(field, value), null);
      assert.equal(pagePickerProblem(checks.find(field => field.type === "color")!, "bad"), "Pick a colour.");
    }
    assert.ok(offeredFields([tree], [visible], "post").every(field => field.offered === false));
  }
  const trees = [compiled(page(form('<Text live>{bot.data("preview").answer}</Text>') + '<Form action={bot.method("other")}><Tag live text={bot.data("preview").label} /></Form>')).tree];
  assert.deepEqual(pageLiveMethods(trees, "preview"), ["save", "other"], "each Form's own action still supplies checks");
});

test("non-live Modals reuse a page or Window read, independent of source order", () => {
  const modal = '<Modal of={bot.data("dialog")} />', words = '<Text>{bot.data("dialog").title}</Text>';
  const window = (body: string) => `<List of={bot.data("rows")} opens="edit">{(row) => <Text>{row.name}</Text>}</List><Window id="edit" title="Edit">{(row) => <Section>${body}</Section>}</Window>`;
  for (const body of [modal + words, words + modal]) {
    assert.equal(compiled(page(body)).tree.data.length, 1);
    assert.equal(compiled(page(window(body))).tree.data.length, 2);
    assert.equal(compiled(page(window(body.replaceAll('bot.data("dialog")', 'bot.data("dialog", {id:row.id})')))).tree.data.length, 2);
  }
  assert.ok(compiled(page(window('<Modal of={row.dialog} />'))).ok);
  for (const body of [
    modal, modal + modal, modal + words.replace('"dialog"', '"other"'),
    modal + words.replace('bot.data("dialog")', 'bot.data("dialog", {kind:"other"})'),
    modal + '<Text when={bot.data("dialog").visible}>Fixed words</Text>',
    modal + window(words), words + window(modal),
    modal + form('<Text live>{bot.data("dialog").title}</Text>'),
  ]) {
    const result = compilePage("ui/index.tsx", page(body));
    assert.ok(!result.ok && result.problems.some(problem => problem.code === "modal_fetch" && problem.part === "Modal"), JSON.stringify(result));
  }
  for (const source of ['of={config.dialog}', 'of="dialog"']) {
    const result = compilePage("ui/index.tsx", page(`<Modal ${source} />`));
    assert.ok(!result.ok && result.problems.some(problem => problem.code === "modal_source" && problem.part === "Modal"));
  }
});

test("pruning live displays drops their fetches and defaults with unavailable controls", () => {
  const body = '<Field name="on" label="On" type="select" choices={bot.data("private").choices} default="yes" /><Text showIf={{key:"on",equals:"yes"}}>Help</Text><Text live showIf={{key:"on",equals:"yes"}}>{bot.data("preview").answer}</Text><Modal live of={bot.data("dialog")} />';
  // The controller needs literal choices, so use its data-bound default to test access pruning.
  const tree = compiled(page('<Text>Still here</Text>' + form(body.replace('choices={bot.data("private").choices} default="yes"', 'choices={[{label:"Yes",value:"yes"}]} default={bot.data("private").choice}')))).tree;
  const kept = prunePage({...tree,access:"member"}, "member", {data:{private:"owner",preview:"member",dialog:"member"},methods:{save:"member"}})!;
  assert.ok(!parts(kept.root).some(node => node.p?.showIf));
  assert.deepEqual(kept.data.map(fetch => fetch.name), ["dialog"]);
  assert.deepEqual(kept.data[0]!.args, {});
});

test("live fetches from every kind of part get only their Form's own action's field checks", async () => {
  const { pageLiveMethods, pagePickerFields, pageVisibleArgs, pageNormalizedArgs, pageMessagePaths } = await import("../src/api/page-fields.ts");
  const tree = compiled(fixture("live-parts")).tree;
  for (const name of ["preview", "dialog"]) assert.deepEqual(pageLiveMethods([tree], name), ["save"]);
  const body = '<Field name="color" label="Colour" type="color" /><Field name="on" label="On" type="boolean" /><Text showIf={{key:"on",equals:true}}>Help</Text><Text live>{bot.data("answer").text}</Text><Tag live text={bot.data("answer").label} tone={bot.data("tone").value} /><Submit action={bot.method("post")} label="Post" />';
  const trees = [compiled(page(form(body))).tree];
  for (const name of ["answer", "tone"]) assert.deepEqual(pageLiveMethods(trees, name), ["save"]);
  assert.deepEqual(pagePickerFields(trees, "post").map(field => field.name), ["color"]);
  const args = {on:false,color:"#abcdef"};
  assert.deepEqual(pageVisibleArgs(trees, "post", args), args, "showIf on a display part does not drop arguments");
  assert.deepEqual(pageNormalizedArgs(pagePickerFields(trees, "post"), args), {on:false,color:0xabcdef});
  assert.deepEqual(pageMessagePaths([compiled(fixture("modal")).tree], "dialog"), []);
});

test("FieldLists cap explicit, default and stored maxima at 25 rows", async () => {
  const { pagePickerFields, pagePickerProblem, pageBoundedArgs } = await import("../src/api/page-fields.ts");
  for (const source of [fixture("large-field-list"), fixture("large-field-list").replace(' max={25}', '')]) {
    const tree = compiled(source).tree;
    // Stored declarations are untrusted, even if an earlier compiler accepted a larger max.
    const stored = structuredClone(tree);
    parts(stored.root).find(node => node.t === "FieldList")!.p!.max = {lit:100};
    for (const candidate of [tree, stored]) for (const method of ["save", "post"]) {
      const fields = pagePickerFields([candidate], method), list = fields.find(field => field.type === "list")!;
      assert.equal(list.max, 25);
      assert.equal(pagePickerProblem(list, Array.from({length:25}, () => ({name:"Item"}))), null);
      assert.ok(pagePickerProblem(list, Array.from({length:26}, () => ({name:"Item"}))));
      assert.equal(pageBoundedArgs(fields, {items:Array.from({length:26}, () => ({name:"Item"}))})?.field, "items");
    }
  }
  const refused = compilePage("ui/index.tsx", fixture("refuse-field-list-26"));
  assert.ok(!refused.ok);
  assert.match(refused.problems.find(problem => problem.code === "prop_integer")!.message, /at most 25 rows.*Write max=\{25\}/);
});

test("round 1 kit 5 fixtures retain their exact bytes", async () => {
  const { createHash } = await import("node:crypto");
  // Captured from this branch's committed round 1 compiler, including the source hash and key order.
  const hashes = {
    "submits": "c8b63db71c59f0f5038e7d15fa9c9b06e3309f02bf4bc072a754b6c4884cff7d",
    "submit-window": "5bd760d9512a9972a5ced22caa1f90bc327d90b91cd1fd053a07489442883491",
    "inner-list": "8767bf90d3de3d15c25116f39f142c26638fd5b278fbc01c3288193a7e28b554",
    "inner-table": "938f43b03c1132bdbaaf1ba4c9e5b11ceb86237f9e8352b1beb7c5539a6375e9",
    "kit4-only": "03c02ffdc90788338f00d36094a25175abcadc3374bdf437a72a2f90fa087c3b",
  };
  for (const [name, hash] of Object.entries(hashes)) assert.equal(createHash("sha256").update(JSON.stringify(compiled(fixture(name)).tree)).digest("hex"), hash, name);
});

test("picture Fields use kit 5 in Forms, FieldLists, Button windows and Window rows", () => {
  for (const name of ["picture-form", "picture-list", "picture-button", "picture-window"]) {
    const result = compiled(fixture(name));
    assert.equal(result.tree.kit, 5, name);
    const fields = parts(result.tree.root).filter(node => node.t === "Field" && node.p?.type && "lit" in node.p.type && node.p.type.lit === "picture");
    assert.ok(fields.length, name);
    assert.ok(fields.some(field => field.p?.required && "lit" in field.p.required && field.p.required.lit === true), name);
    assert.ok(result.methodFields.some(field => field.type === "picture"), name);
  }
  const field = '<Field name="banner" label="Banner" type="picture" />';
  for (const body of [form(field), form(`<FieldList name="pictures" label="Pictures">${field}</FieldList>`), `<Button action={bot.method("save")} label="Save" confirm="Save this banner?">${field}</Button>`]) {
    for (const access of ["guildAdmin", "owner"] as const) assert.equal(compiled(page(body), { methods: { save: { access } } }).tree.kit, 5);
  }
  const fields = parts(compiled(fixture("picture-form")).tree.root).filter(node => node.t === "Field");
  assert.deepEqual(fields[0]!.p!.default, { data: 0, path: ["banner"] });
  assert.deepEqual(fields[0]!.p!.hint, { lit: "Choose a banner." });
  assert.deepEqual(fields[1]!.p!.default, { config: "banner" });
  assert.deepEqual(fields[1]!.p!.hint, { config: "help" });
  const windowFields = parts(compiled(fixture("picture-window")).tree.root).filter(node => node.t === "Field");
  for (const field of windowFields) {
    assert.deepEqual(field.p!.default, { row: ["banner"] });
    assert.deepEqual(field.p!.hint, { row: ["help"] });
  }
});

test("picture defaults keep string values and refuse other literal shapes, including row cells", () => {
  const field = (props: string) => `<Field name="banner" label="Banner" type="picture" ${props} />`;
  const list = (value: string) => `<FieldList name="pictures" label="Pictures" default={[{ banner: ${value} }]}>${field("")}</FieldList>`;
  for (const value of ['"pic_0123456789abcdefghjkmnpqrst"', '""']) {
    const node = parts(compiled(page(form(field(`default={${value}}`)))).tree.root).find(node => node.t === "Field")!;
    assert.deepEqual(node.p!.default, { lit: JSON.parse(value) });
    compiled(page(form(list(value))));
  }
  for (const value of ["null", "false", "42", "[]", '{ id: "pic_0123456789abcdefghjkmnpqrst" }']) {
    for (const [body, part] of [[field(`default={${value}}`), "Field"], [list(value), "FieldList"]]) {
      const result = compilePage("ui/index.tsx", page(form(body!)));
      assert.ok(!result.ok);
      assert.ok(result.problems.some(problem => problem.code === "picture_default" && problem.part === part), JSON.stringify(result));
    }
  }
});

test("picture declarations agree by method and field path across pages and Submit actions", () => {
  const field = (type: string, name = "banner") => `<Field name="${name}" label="Banner" type="${type}" />`;
  for (const inList of [false, true]) for (const reverse of [false, true]) {
    const body = (type: string) => inList ? `<FieldList name="pictures" label="Pictures">${field(type)}</FieldList>` : field(type);
    const first = page(form(body(reverse ? "text" : "picture") + submit));
    const other = (type: string) => page(form(body(type)).replace('bot.method("save")', 'bot.method("post")'));
    const result = compilePages({ "ui/index.tsx": first, "ui/other.tsx": other(reverse ? "picture" : "text") }, manifest);
    const conflict = result.problems.find(problem => problem.code === "field_conflict");
    assert.equal(conflict?.part, "Field");
    assert.equal(conflict?.prop, "type");
    assert.ok(conflict?.message.includes(inList ? "pictures[].banner" : "banner"));
    assert.match(conflict!.message, /write <Field/);
    assert.deepEqual(compilePages({ "ui/index.tsx": first, "ui/other.tsx": other(reverse ? "text" : "picture") }, manifest).problems, []);
  }
  const source = page(form(field("picture") + submit));
  const other = (body: string) => compilePages({ "ui/index.tsx": source, "ui/other.tsx": page(body) }, manifest);
  assert.deepEqual(other(form(field("text", "other"))).problems, [], "different field names are independent");
  assert.ok(other('<Button action={bot.method("post")} label="Post" args={{ banner: "old" }} />').problems.some(problem => problem.code === "field_arg_clash"));
  assert.deepEqual(other(`<Button action={bot.method("post")} label="Post" confirm="Post this banner?">${field("picture")}</Button>`).problems, []);
  const paths = form(field("picture") + `<FieldList name="pictures" label="Pictures">${field("text")}</FieldList>`);
  assert.deepEqual(compilePages({ "ui/index.tsx": page(paths) }, manifest).problems, [], "top-level and row-cell names are independent");
});

test("the server checks every picture value: shape in pagePickerProblem, the id against this bot and server, and no store fails closed", async () => {
  const { pagePickerFields, pageFieldValues, pageNormalizedArgs, pageVisibleArgs, pageBoundedArgs, pagePickerProblem, pagePictureProblem, serverPicker } = await import("../src/api/page-fields.ts");
  const id = "pic_0123456789abcdefghjkmnpqrst";
  const scope = { bot: "b00000000000000aa", guild: "100000000000000000", preview: false };
  for (const method of ["save", "post"]) {
    const trees = [compiled(fixture("picture-form")).tree];
    const fields = pagePickerFields(trees, method);
    assert.deepEqual(fields.filter(field => field.type === "picture").map(field => field.name), ["banner", "fallback", "extra"]);
    const args = { banner: id, fallback: "", enabled: false, extra: id };
    const visible = pageVisibleArgs(trees, method, args);
    assert.deepEqual(visible, { banner: id, fallback: "", enabled: false });
    assert.equal(args.extra, id, "visibility does not change the caller's object");
    assert.deepEqual(pageNormalizedArgs(fields, visible), visible);
    assert.equal(pageBoundedArgs(fields, visible), null);
    const values = pageFieldValues(fields, visible).filter(({ field }) => field.type === "picture");
    assert.deepEqual(values.map(({ field, value }) => [field.name, value]), [["banner", id], ["fallback", ""]]);
    assert.deepEqual(pageFieldValues(fields, {}), [], "an empty omitted picture supplies no value");
    for (const { field, value } of values) {
      assert.equal(field.multiple, false);
      assert.equal(serverPicker(field), false, "picture ids are not Discord ids");
      assert.equal(pagePickerProblem(field, value), null, "a string is the right shape; the id is checked against the store");
      if (value === "") await pagePictureProblem(field, value, undefined, scope);
      else await assert.rejects(pagePictureProblem(field, value, undefined, scope), /Pick a picture again/, "with no picture store, an id is refused");
      for (const bad of [id, "https://evil.example/x.png", "pic_other_server", " "]) {
        await assert.rejects(pagePictureProblem(field, bad, undefined, scope), /Pick a picture again/);
      }
      for (const bad of [123, false, [], {}]) assert.equal(pagePickerProblem(field, bad), "Pick a picture again.");
    }
  }
  const trees = [compiled(fixture("picture-list")).tree];
  for (const method of ["save", "post"]) {
    const fields = pagePickerFields(trees, method);
    const picture = fields.find(field => field.type === "picture")!;
    assert.deepEqual([picture.name, picture.list, picture.key], ["pictures[].banner", "pictures", "banner"]);
    const args = { pictures: [{ enabled: true, banner: id }, { enabled: false, banner: id }, { enabled: true, banner: "" }, {}] };
    const visible = pageVisibleArgs(trees, method, args);
    assert.deepEqual(visible, { pictures: [{ enabled: true, banner: id }, { enabled: false }, { enabled: true, banner: "" }, {}] });
    assert.deepEqual(pageNormalizedArgs(fields, visible), visible);
    assert.equal(pageBoundedArgs(fields, visible), null);
    assert.deepEqual(pageFieldValues(fields, visible).filter(({ field }) => field.type === "picture").map(({ field, value }) => [field.name, field.list, field.key, value]), [
      ["pictures.0.banner", "pictures", "banner", id], ["pictures.2.banner", "pictures", "banner", ""],
    ]);
    for (const {field, value} of pageFieldValues(fields, visible).filter(({field}) => field.type === "picture")) {
      assert.equal(pagePickerProblem(field, value), null);
      if (value !== "") await assert.rejects(pagePictureProblem(field, value, undefined, scope), /Pick a picture again/);
    }
  }
  for (const name of ["picture-button", "picture-window"]) {
    const tree = compiled(fixture(name)).tree;
    for (const method of tree.methods) assert.ok(pagePickerFields([tree], method).some(field => field.type === "picture"), `${name}: ${method}`);
  }
});

test("picture defaults and offers follow the existing tree pruning rules", async () => {
  const { offeredFields, pagePickerFields } = await import("../src/api/page-fields.ts");
  const tree = compiled(fixture("picture-form").replace('title="Pictures"', 'title="Pictures" access="guildAdmin"')).tree;
  const pruned = prunePage(tree, "guildAdmin", { data: { welcome: "owner" }, methods: { save: "guildAdmin", post: "owner" } })!;
  assert.ok(pruned);
  assert.ok(!parts(pruned.root).some(node => node.t === "Field" && node.p?.name && "lit" in node.p.name && node.p.name.lit === "banner"));
  assert.deepEqual(pagePickerFields([pruned], "post"), []);
  const offered = offeredFields([tree], [pruned], "save");
  assert.equal(offered.find(field => field.name === "banner")!.offered, false);
  assert.equal(offered.find(field => field.name === "fallback")!.offered, undefined);
  const incompatible = compiled(page(form('<Field name="banner" label="Banner" type="text" />'))).tree;
  for (const trees of [[tree, incompatible], [incompatible, tree]]) {
    assert.equal(pagePickerFields(trees, "save").find(field => field.name === "banner")!.conflict, true);
  }
});

test("the changed SDK declarations keep the compiler's prop names and required props", async () => {
  const ts = (await import("typescript")).default;
  const parse = (path: string) => ts.createSourceFile(path, readFileSync(new URL(path, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
  const compiler = parse("../src/shared/pages/compile.ts"), sdk = parse("../src/runtime/bot-sdk.d.ts");
  const rules = compiler.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText(compiler) === "RULES")!.initializer!;
  assert.ok(ts.isObjectLiteralExpression(rules));
  const ui = sdk.statements.find(node => ts.isModuleDeclaration(node) && node.name.getText(sdk) === '"@camel/ui"')!;
  assert.ok(ts.isModuleDeclaration(ui) && ui.body && ts.isModuleBlock(ui.body));
  const declarations = ui.body.statements.filter(ts.isInterfaceDeclaration);
  const fieldType = declarations.find(node => node.name.text === "FieldProps")!.members.find(node => ts.isPropertySignature(node) && node.name.getText(sdk) === "type")!;
  assert.ok(ts.isPropertySignature(fieldType) && fieldType.type && ts.isUnionTypeNode(fieldType.type));
  const fieldTypes = compiler.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText(compiler) === "FIELD_TYPES")!.initializer!;
  assert.ok(ts.isAsExpression(fieldTypes) && ts.isArrayLiteralExpression(fieldTypes.expression));
  assert.deepEqual(fieldType.type.types.map(node => node.getText(sdk)), fieldTypes.expression.elements.map(node => node.getText(compiler)));
  for (const component of rules.properties.filter(ts.isPropertyAssignment)) {
    const name = component.name.getText(compiler);
    if (!["Text", "Tag", "Message", "Modal", "Submit", "Stat", "List", "Table", "Field", "FieldList"].includes(name)) continue;
    assert.ok(ts.isObjectLiteralExpression(component.initializer));
    const table = component.initializer.properties.find(node => ts.isPropertyAssignment(node) && node.name.getText(compiler) === "props")!;
    assert.ok(ts.isPropertyAssignment(table) && ts.isObjectLiteralExpression(table.initializer));
    const props = table.initializer.properties.filter(ts.isPropertyAssignment);
    const members = declarations.find(node => node.name.text === `${name}Props`)!.members.filter(ts.isPropertySignature).filter(node => node.name.getText(sdk) !== "children");
    assert.deepEqual(members.map(node => node.name.getText(sdk)).sort(), props.map(node => node.name.getText(compiler)).sort(), name);
    for (const prop of props) {
      const required = ts.isObjectLiteralExpression(prop.initializer) && prop.initializer.properties.some(node => ts.isPropertyAssignment(node) && node.name.getText(compiler) === "required" && node.initializer.kind === ts.SyntaxKind.TrueKeyword);
      assert.equal(!members.find(node => node.name.getText(sdk) === prop.name.getText(compiler))!.questionToken, required, `${name}.${prop.name.getText(compiler)}`);
    }
  }
});
