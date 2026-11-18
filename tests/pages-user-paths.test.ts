import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { compilePage, shownPageUserPaths } from "../src/shared/pages/compile.ts";
import { pageNameFields } from "../src/shared/pages/name-paths.ts";
import type { PageTree } from "../src/shared/pages/tree.ts";
import { PAGE_EACH } from "../src/api/page-paths.ts";
import { pageUserPaths } from "../src/api/page-users.ts";
import { compilePages } from "../src/api/pages.ts";
import type { BotManifest } from "../src/types.ts";

const page = (body: string) => `import { Page, Section, Text, Stat, Table, List, Button, Form, Field, Window, bot, config } from "@camel/ui";
export default (<Page title="Test">
${body}
</Page>);`;
const send = `<Button action={bot.method("kick")} args={{ member: row.user_id }} label="Kick member" />`;
const table = `<Table of={bot.data("people")} columns={[{ key: "user_id", label: "Member", format: "user" }]} />`;
const sendingList = `<List of={bot.data("people")}>{(row) => <Section><Text>{row.name}</Text>
${send}
</Section>}</List>`;
const words = (value: string, file = "") => `${value} is shown with format="user"${file ? ` on ${file}` : ""}, so the page gets "@name" in it, not the id, and this would send the name. Return the name in its own field and show that, or show the person with <Person name={row.name} avatar={row.avatar} />.`;
const refused = (source: string) => {
  const result = compilePage("ui/index.tsx", source);
  assert.equal(result.ok, false, source);
  if (result.ok) throw new Error("should be refused");
  return result.problems[0]!;
};

test("one data name across two lists: a Table's user column cannot be sent by the other list (review F1a)", () => {
  for (const body of [`${table}\n${sendingList}`, `${sendingList}\n${table}`]) {
    const source = page(body);
    const problem = refused(source);
    assert.equal(problem.message, words("row.user_id"));
    assert.equal(source.split("\n")[problem.line - 1], send);
  }
});

test("a Window's inner list can rewrite its opener's row, sent by both its Button and fetch (review F1b)", () => {
  const opener = `<List of={bot.data("cases", { view: "open" })} opens="member">{(row) => <Text>{row.name}</Text>}</List>`;
  const inner = `<List of={bot.data("cases", { view: "member", member: row.user_id })}>{(item) => <Text format="user">{item.user_id}</Text>}</List>`;
  const window = (body: string) => `${opener}
<Window id="member" title="Member">{(row) => <Section><Text title>{row.name}</Text>
${body}
</Section>}</Window>`;
  // The review's whole layout, then each send in isolation: one cannot mask a missing check for the other.
  for (const body of [`${send}\n${inner}`, inner, `${send}\n${inner.replace("member: row.user_id", "member: row.id")}`]) {
    const source = page(window(body));
    const problem = refused(source);
    assert.equal(problem.message, words("row.user_id"));
    assert.match(source.split("\n")[problem.line - 1]!, /args=|bot.data\("cases", \{ view: "member"/);
  }
});

test("another page's user format refuses the sending page at its send, naming the showing file (review F1c)", () => {
  const manifest: BotManifest = { ui: {
    data: { people: { access: "member", input: { type: "object" } } },
    methods: { kick: { access: "member", input: { type: "object" } } },
  } };
  // Compile order cannot hide the conflict: the sending file is before, then after, the showing file.
  for (const file of ["ui/index.tsx", "ui/z-send.tsx"]) {
    const result = compilePages({ [file]: page(sendingList), "ui/people.tsx": page(table) }, manifest);
    assert.deepEqual(result.problems, [{ file, line: 4, code: "user_name_sent", part: "Page", message: words("row.user_id", "ui/people.tsx") }]);
  }
  // A different name, or a sibling field, is safe even across pages.
  const other: BotManifest = { ui: { ...manifest.ui!, data: { ...manifest.ui!.data, others: { access: "member", input: { type: "object" } } } } };
  for (const source of [sendingList.replace('bot.data("people")', 'bot.data("others")'), sendingList.replace("member: row.user_id", "member: row.id")]) {
    assert.deepEqual(compilePages({ "ui/index.tsx": page(source), "ui/people.tsx": page(table) }, other).problems, []);
  }
});

test("a plain data value shown as a user cannot be sent by a Button or Form (review F1d)", () => {
  for (const action of [
    `<Button action={bot.method("kick")} args={{ member: bot.data("guild").owner_id }} label="Kick owner" />`,
    `<Form action={bot.method("kick")} args={{ member: bot.data("guild").owner_id }} submit="Kick owner"><Field name="reason" label="Reason" type="text" /></Form>`,
  ]) {
    assert.equal(refused(page(`<Stat label="Owner" value={bot.data("guild").owner_id} format="user" />\n${action}`)).message,
      words('bot.data("guild").owner_id'));
  }
});

test("sending a containing row or data object also sends a nested user field; sibling paths stay separate", () => {
  for (const shown of [`<Text format="user">{row.author.id}</Text>`, `<Stat label="Author" value={row.author.id} format="user" />`]) {
    for (const value of ["row", "row.author", "row.author.id"]) {
      const form = `<Form action={bot.method("kick")} args={{ member: ${value} }} submit="Go"><Field name="reason" label="Reason" type="text" /></Form>`;
      assert.equal(refused(page(`<List of={bot.data("people").rows}>{(row) => <Section>${shown}${form}</Section>}</List>`)).message, words(value));
    }
    assert.equal(compilePage("ui/index.tsx", page(`<List of={bot.data("people").rows}>{(row) => <Section>${shown}${send.replace("row.user_id", "row.author.other_id")}</Section>}</List>`)).ok, true);
  }
  for (const value of ['bot.data("guild")', 'bot.data("guild").owner']) {
    assert.equal(refused(page(`<Text format="user">{bot.data("guild").owner.id}</Text>${send.replace("row.user_id", value)}`)).message, words(value));
  }
  // A fixed row index is part of the Table's each-row path too, in either direction.
  const indexed = 'bot.data("people")[0].user_id';
  assert.equal(refused(page(`${table}${send.replace("row.user_id", indexed)}`)).message, words(indexed));
  assert.equal(refused(page(`<Text format="user">{${indexed}}</Text>${sendingList}`)).message, words("row.user_id"));
});

test("compile results expose absolute paths, and a Window's sends once with every opener's rows", () => {
  const source = page(`<List of={bot.data("people").rows} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<List of={bot.data("staff").members} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<Window id="member" title="Member">{(row) => <Section><Text>{row.name}</Text>
${send}
<Text>{bot.data("history", { member: row.user_id })}</Text>
</Section>}</Window>`);
  const result = compilePage("ui/index.tsx", source);
  assert.ok(result.ok);
  assert.deepEqual(result.shownUsers, []);
  assert.deepEqual(result.sentValues, []);
  // Not multiplied out: each send is sent for the rows of every list that opens the Window.
  const sent = [{ path: ["user_id"], value: "row.user_id", line: 6 }, { path: ["user_id"], value: "row.user_id", line: 7 }];
  assert.deepEqual(result.openerSends.map(({ name, path, sent }) => ({ name, path, sent: sent.map(({ path, value, source }) => ({ path, value, line: source.line })) })), [
    { name: "people", path: ["rows"], sent },
    { name: "staff", path: ["members"], sent },
  ]);
  assert.equal(result.openerSends[0]!.sent, result.openerSends[1]!.sent);
});

const range = (length: number) => Array.from({ length }, (_, index) => index);
const others = [..."bcdefghij"].map(letter => `ui/${letter}.tsx`);
const manifest: BotManifest = { ui: {
  data: { a: { access: "member", input: { type: "object" } } },
  methods: { m: { access: "guildAdmin", input: { type: "object" } }, kick: { access: "member", input: { type: "object" } } },
} };
const timedPages = (files: Record<string, string>) => {
  const start = performance.now();
  const result = compilePages(files, manifest);
  return { codes: result.problems.map(problem => problem.code), ms: performance.now() - start };
};

test("checks across pages are bounded as one page's are (security B2, finding 1)", () => {
  // One page's Window, opened by 200 lists of their own rows, sends 1,000 fields; nine pages show those rows' uid as users.
  const quiet = timedPages({
    "ui/a.tsx": page(`${range(200).map(index => `<Table of={bot.data("a").p${index}} columns={[{ key: "x", label: "X" }]} opens="w" />`).join("\n")}
<Window id="w" title="W">{(row) => <Section><Button action={bot.method("kick")} label="Go" args={{ ${range(1000).map(index => `v${index}: row.v${index}`).join(", ")} }} /></Section>}</Window>`),
    ...Object.fromEntries(others.map(file => [file, page(range(64).map(index => `<Table of={bot.data("a").p${index}} columns={[{ key: "uid", label: "U", format: "user" }]} />`).join("\n"))])),
  });
  assert.deepEqual(quiet.codes, []);
  assert.ok(quiet.ms < 1000, `quiet took ${Math.round(quiet.ms)} ms`);
  // 500 places send a field the nine other pages show: 20 refusals and the line that says there are more.
  const sending = timedPages({
    "ui/a.tsx": page(`<Table of={bot.data("a")} columns={[{ key: "x", label: "X" }]} opens="w" />
<Window id="w" title="W">{(row) => <Section>${range(500).map(index => `<Button action={bot.method("kick")} label="Go" args={{ v: row.v${index} }} />`).join("\n")}</Section>}</Window>`),
    ...Object.fromEntries(others.map(file => [file, page(`<Table of={bot.data("a")} columns={[${range(64).map(index => `{ key: "v${index}", label: "V", format: "user" }`).join(", ")}]} />`)])),
  });
  assert.deepEqual(sending.codes, [...range(20).map(() => "user_name_sent"), "more_problems"]);
  assert.ok(sending.ms < 1000, `sending took ${Math.round(sending.ms)} ms`);
  // A Field's type disagrees across pages 1,500 times.
  const fields = timedPages(Object.fromEntries(["ui/a.tsx", ...others].map((file, order) => [file, page(range(100).map(index => `<Form action={bot.method("m")}>${range(3).map(field => `<Field name="f${index}_${field}" label="F" type="${order % 2 ? "role" : "channel"}" />`).join("")}</Form>`).join("\n"))])));
  assert.deepEqual(fields.codes, [...range(20).map(() => "field_conflict"), "more_problems"]);
  assert.ok(fields.ms < 1000, `fields took ${Math.round(fields.ms)} ms`);
});

test("ordinary pages still report every problem across files at once", () => {
  const result = compilePages({
    "ui/a.tsx": page(`<Form action={bot.method("m")}><Field name="target" label="T" type="role" /><Field name="where" label="W" type="channel" /><Field name="when" label="W" type="date" /></Form>
<Table of={bot.data("a")} columns={[{ key: "user_id", label: "Member", format: "user" }]} />`),
    "ui/b.tsx": page(`<Form action={bot.method("m")} args={{ target: "x" }}><Field name="where" label="W" type="role" /><Field name="when" label="W" type="datetime" /></Form>
<List of={bot.data("a")}>{(row) => <Button action={bot.method("kick")} args={{ member: row.user_id }} label="Kick" />}</List>`),
  }, manifest);
  assert.deepEqual(result.problems.map(({ code, file, line }) => [code, file, line]), [
    ["user_name_sent", "ui/b.tsx", 4], ["field_conflict", "ui/b.tsx", 3], ["field_conflict", "ui/b.tsx", 3], ["field_arg_clash", "ui/b.tsx", 3],
  ]);
  assert.equal(result.problems[0]!.message, words("row.user_id", "ui/a.tsx"));
});

test("the compiler's shown paths match the server's rewrite walk for every fixture and mixed bindings", () => {
  const trees: Array<[string, PageTree]> = [];
  for (const dir of ["", "kit2/"]) {
    const root = new URL(`./fixtures/pages/${dir}`, import.meta.url);
    for (const name of readdirSync(root).filter(name => name.endsWith(".json"))) {
      trees.push([`${dir}${name}`, JSON.parse(readFileSync(new URL(name, root), "utf8")) as PageTree]);
    }
  }
  for (const body of [
    `<Stat label="Owner" value={bot.data("guild").owner.id} format="user" /><Text format="user">by {bot.data("guild").mods[0].id} and {config.owner}</Text>`,
    `<List of={bot.data("people").rows}>{(row) => <Section><Text format="user">{row.author.id} {bot.data("guild").owner.id}</Text><Stat label="Other" value={row.mods[0].id} format="user" /></Section>}</List>${table}`,
    `<List of={bot.data("people").rows} opens="member">{(row) => <Text>{row.name}</Text>}</List><Window id="member" title="Member">{(row) => <Section><Text>{row.name}</Text><List of={bot.data("cases", { member: row.id }).rows}>{(item) => <Text format="user">{item.author.id}</Text>}</List><Text format="user">{bot.data("guild").owner.id}</Text></Section>}</Window>`,
  ]) {
    const result = compilePage("ui/index.tsx", page(body));
    assert.ok(result.ok);
    assert.deepEqual(result.shownUsers, shownPageUserPaths(result.tree));
    trees.push([body, result.tree]);
  }
  for (const [label, tree] of trees) {
    const shown = shownPageUserPaths(tree);
    for (const name of new Set([...tree.data.map(fetch => fetch.name), "absent"])) {
      const expected = shown.filter(path => path.name === name).map(({ path }) => path.map(part => part === "*" ? PAGE_EACH : part));
      assert.deepEqual(pageUserPaths([tree], name), expected, `${label}: ${name}`);
    }
  }
});

test("an inner opener counts once across many outer openers and cannot follow a stored third level", () => {
  const root = '<List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>';
  const outer = '<Window id="panel" title="Panel">{(row) => <List of={bot.data("categories", { panel: row.id })} opens="category">{(c) => <Text>{c.name}</Text>}</List>}</Window>';
  const inner = '<Window id="category" title="Category">{(c) => <Section><Text format="role">{c.role}</Text><Table of={bot.data("members", { category: c.id })} columns={[{ key: "user_id", label: "Member", format: "user" }]} /></Section>}</Window>';
  const result = compilePage("ui/index.tsx", page(root.repeat(60) + outer + inner));
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(pageNameFields(result.tree), [
    { name: "categories", path: [PAGE_EACH, "role"], format: "role" },
    { name: "members", path: [PAGE_EACH, "user_id"], format: "user" },
  ]);
  assert.deepEqual(result.shownUsers, [{ name: "members", path: ["*", "user_id"] }]);
  assert.equal(result.openerSends.filter(opener => opener.name === "categories").length, 1);
  const category = result.tree.root.c!.find(node => "t" in node && node.t === "Window" && node.p?.id && "lit" in node.p.id && node.p.id.lit === "category");
  assert.ok(category && "t" in category);
  category.row!.c!.push({ t: "List", p: { of: { data: 2, path: [] }, opensOver: { lit: "third" } }, row: { t: "Text", c: [{ row: ["name"] }] } });
  result.tree.root.c!.push({ t: "Window", p: { id: { lit: "third" } }, row: { t: "Text", p: { format: { lit: "role" } }, c: [{ row: ["secret"] }] } });
  assert.equal(pageNameFields(result.tree).length, 2);
});

test("inner Window sends are compared with names in their own opener's rows", () => {
  const body = `<Table of={bot.data("categories")} columns={[{ key: "user_id", label: "Member", format: "user" }]} />
<List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>
<Window id="panel" title="Panel">{(row) => <List of={bot.data("categories", { panel: row.id })} opens="category">{(c) => <Text>{c.name}</Text>}</List>}</Window>
<Window id="category" title="Category">{(row) => <Section>${send}<Text>{bot.data("details", { member: row.user_id }).note}</Text></Section>}</Window>`;
  const result = compilePage("ui/index.tsx", page(body));
  assert.ok(!result.ok);
  assert.equal(result.problems.filter(problem => problem.code === "user_name_sent").length, 2);
  const safe = compilePage("ui/index.tsx", page(body.replaceAll('member: row.user_id', 'member: row.id')));
  assert.ok(safe.ok, JSON.stringify(safe));
  assert.equal(safe.openerSends.filter(opener => opener.name === "categories").length, 1);
  assert.equal(safe.openerSends.find(opener => opener.name === "categories")!.sent.length, 2);
});

test("inner openers share the 64-name budget and keep the 16-field depth bound", () => {
  const opener = '<List of={bot.data("categories")} opens="category">{(c) => <Text>{c.name}</Text>}</List>';
  const source = (count: number, read = 'c.role') => page(`<List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>
<Window id="panel" title="Panel">{(row) => <Section>${opener.repeat(count)}</Section>}</Window>
<Window id="category" title="Category">{(c) => <Text format="role">{${read}}</Text>}</Window>`);
  const sixtyFour = compilePage("ui/index.tsx", source(64));
  assert.ok(sixtyFour.ok, JSON.stringify(sixtyFour));
  assert.equal(pageNameFields(sixtyFour.tree).length, 64);
  const tooMany = compilePage("ui/index.tsx", source(65));
  assert.ok(!tooMany.ok);
  assert.ok(tooMany.problems.some(problem => problem.code === "name_fields"));
  const tooDeep = compilePage("ui/index.tsx", source(1, 'c.' + Array(16).fill('role').join('.')));
  assert.ok(!tooDeep.ok);
  assert.ok(tooDeep.problems.some(problem => problem.code === "name_depth"));
});

test("Modal previews contribute no name paths on the page, in Window rows or in Forms", () => {
  const source = `import { Page, List, Text, Window, Modal, Message, Form, Field, bot } from "@camel/ui";
    export default <Page title="Forms">
      <Modal of={bot.data("dialog")} /><Text>{bot.data("dialog").help}</Text>
      <List of={bot.data("rows")} opens="edit">{(row) => <Text>{row.name}</Text>}</List>
      <Window id="edit" title="Edit">{(row) => <Modal of={row.dialog} />}</Window>
      <Form action={bot.method("save")}><Field name="text" label="Text" type="text" /><Modal of={bot.data("dialog")} live /></Form>
      <Message of={bot.data("message")} />
    </Page>;`;
  const result = compilePage("ui/index.tsx", source);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(pageNameFields(result.tree).map(({name,format,path}) => ({name,format,path})), [{name:"message",format:"message",path:[]}]);
  assert.deepEqual(shownPageUserPaths(result.tree), []);
});
