import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { compilePage, shownPageUserPaths } from "../src/shared/pages/compile.ts";
import type { PageTree } from "../src/shared/pages/tree.ts";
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

test("compile results expose absolute paths and map a Window's sends through every opener", () => {
  const source = page(`<List of={bot.data("people").rows} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<List of={bot.data("staff").members} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<Window id="member" title="Member">{(row) => <Section><Text>{row.name}</Text>
${send}
<Text>{bot.data("history", { member: row.user_id })}</Text>
</Section>}</Window>`);
  const result = compilePage("ui/index.tsx", source);
  assert.ok(result.ok);
  assert.deepEqual(result.shownUsers, []);
  assert.deepEqual(result.sentValues.map(({ name, path, value, source }) => ({ name, path, value, line: source.line })), [
    { name: "people", path: ["rows", "*", "user_id"], value: "row.user_id", line: 6 },
    { name: "people", path: ["rows", "*", "user_id"], value: "row.user_id", line: 7 },
    { name: "staff", path: ["members", "*", "user_id"], value: "row.user_id", line: 6 },
    { name: "staff", path: ["members", "*", "user_id"], value: "row.user_id", line: 7 },
  ]);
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
      assert.deepEqual(shown.filter(path => path.name === name).map(path => path.path), pageUserPaths([tree], name), `${label}: ${name}`);
    }
  }
});
