// The pages compiler (docs/design/pages.md §1–§2): both example pages compile to their trees, and every construct the
// doc rejects gets the problem that says what to do instead. The trees are snapshots in tests/fixtures/pages/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compilePage, pageIdOf, type PageCompileResult, type PageContext } from "../src/shared/pages/compile.ts";
import { PAGE_LIMITS, type PageNode, type PageTree } from "../src/shared/pages/tree.ts";
import { filePath } from "../src/api/bots.ts";

const LEADERBOARD = `import { Page, Section, Stat, Table, Chart, Button, Settings, Tabs, Tab, bot, config } from "@camel/ui";

export default (
  <Page title="Leaderboard" access="member">
    <Tabs>
      <Tab title="This week">
        <Section columns={2}>
          <Stat label="Players" value={bot.data("week").players} format="number" />
          <Stat label="Points" value={bot.data("week").total} format="number" hint={config.weekStart} />
        </Section>
        <Table of={bot.data("top", { limit: 25 })} numbered empty="No points yet"
          columns={[{ key: "user_id", label: "Player", format: "user" }, { key: "points", label: "Points", format: "number", align: "end" }]} />
        <Chart of={bot.data("week").days} kind="bar" x="day" y="points" label="Points per day" />
      </Tab>
      <Tab title="Manage">
        <Button action={bot.method("resetWeek")} label="Reset this week" tone="danger" confirm="Clear every score in this server?" />
        <Settings />
      </Tab>
    </Tabs>
  </Page>
);
`;

const TICKETS = `import { Page, Section, Stat, List, Text, Button, Form, Field, Settings, bot } from "@camel/ui";

export default (
  <Page title="Tickets" access="guildAdmin">
    <Section columns={3}>
      <Stat label="Open" value={bot.data("stats").open} />
      <Stat label="Closed today" value={bot.data("stats").closedToday} />
      <Stat label="Median time to close" value={bot.data("stats").medianCloseMs} format="duration" />
    </Section>
    <Section title="Open tickets">
      <List of={bot.data("openTickets")} empty="No open tickets">
        {(t) => (
          <Section>
            <Text size="md">{t.title}</Text>
            <Text tone="muted">by </Text><Text format="user">{t.user_id}</Text>
            <Text tone="muted" format="relative">{t.opened_at}</Text>
            <Form action={bot.method("close")} args={{ id: t.id }} submit="Close" confirm="Close this ticket?">
              <Field name="reason" label="Reason" type="text" />
            </Form>
          </Section>
        )}
      </List>
    </Section>
    <Section title="Settings"><Settings /></Section>
  </Page>
);
`;

/** The described `ui` export and config these pages use (P2 compiles them; here they are given). */
const CONTEXT: PageContext = {
  config: ["weekStart"],
  data: {
    top: { access: "member", output: { type: "array", items: { type: "object", properties: { user_id: { type: "string" }, points: { type: "integer" } } } } },
    week: { access: "member", output: { type: "object", properties: { players: { type: "integer" }, total: { type: "integer" }, days: { type: "array", items: { type: "object", properties: { day: { type: "string" }, points: { type: "integer" } } } } } } },
    stats: { access: "guildAdmin", output: { type: "object", properties: { open: {}, closedToday: {}, medianCloseMs: {} } } },
    openTickets: { access: "guildAdmin", output: { type: "array", items: { type: "object", properties: { id: {}, title: {}, user_id: {}, opened_at: {}, channel_id: {} } } } },
  },
  methods: { resetWeek: { access: "guildAdmin" }, close: { access: "guildAdmin" }, reopen: { access: "guildAdmin" } },
};

function compiled(source: string, context: PageContext = {}, path = "ui/index.tsx"): PageCompileResult & { ok: true } {
  const result = compilePage(path, source, context);
  if (!result.ok) throw new Error(`didn't compile: ${JSON.stringify(result.problems)}`);
  return result;
}

function problem(source: string, context: PageContext = {}, path = "ui/index.tsx"): { path: string; line: number; column: number; message: string } {
  const result = compilePage(path, source, context);
  if (result.ok) throw new Error("compiled, and it should not have");
  return result.problems[0]!;
}

/** A page with every `@camel/ui` name imported, so a case writes only the component it is about. */
const page = (body: string, attributes = `title="Test"`) =>
  `import { Page, Section, Text, Stat, Table, List, Chart, Form, Field, Button, Tabs, Tab, Image, Settings, Person, Tag, DiscordLink, bot, config } from "@camel/ui";

export default (
  <Page ${attributes}>
${body}
  </Page>
);
`;

/** A tree without its hash (the snapshot, which changes only with the source). */
const withoutHash = (tree: PageTree) => {
  const { sourceHash, ...rest } = tree;
  return rest;
};
const snapshot = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/pages/${name}.json`, import.meta.url), "utf8")) as unknown;
const fixtureText = (file: string) => readFileSync(new URL(`./fixtures/pages/${file}`, import.meta.url), "utf8");
/** A tree as a fixture file holds it: no hash, two spaces, one newline at the end. Comparing text compares the bytes. */
const bytesOf = (tree: PageTree) => `${JSON.stringify(withoutHash(tree), null, 2)}\n`;
/** A kit 2 page from tests/fixtures/pages/kit2: `<name>.tsx.txt` is the source of `ui/<name>.tsx`, `<name>.json` its tree. */
const kit2 = (name: string, context: PageContext = {}) => compiled(fixtureText(`kit2/${name}.tsx.txt`), context, `ui/${name}.tsx`);
const sameBytes = (name: string) => assert.equal(bytesOf(kit2(name).tree), fixtureText(`kit2/${name}.json`), `kit2/${name}`);

/**
 * Rule 1.2 as a check: a tree holds only what a tab opened last week can read. A node has `t`, `p`, `c` and `row` and
 * nothing else; a value is `lit`, `config`, `data` with `path`, or `row`; a prop may also be `args`. Returns what breaks it.
 */
function unknownShapes(tree: PageTree): string[] {
  const found: string[] = [];
  const value = (item: unknown, where: string) => {
    const keys = item && typeof item === "object" && !Array.isArray(item) ? Object.keys(item).sort().join(",") : "(not an object)";
    if (keys !== "lit" && keys !== "config" && keys !== "data,path" && keys !== "row") found.push(`${where}: a value with ${keys}`);
  };
  const walk = (node: PageNode, where: string) => {
    for (const key of Object.keys(node)) if (!["t", "p", "c", "row"].includes(key)) found.push(`${where}: a node key "${key}"`);
    for (const [name, prop] of Object.entries(node.p ?? {})) {
      if (prop && typeof prop === "object" && "args" in prop) {
        if (Object.keys(prop).length !== 1) found.push(`${where}.${name}: args with more beside it`);
        for (const [argument, item] of Object.entries(prop.args)) value(item, `${where}.${name}.${argument}`);
      } else value(prop, `${where}.${name}`);
    }
    (node.c ?? []).forEach((child, index) => "t" in child ? walk(child, `${where}/${child.t}[${index}]`) : value(child, `${where}[${index}]`));
    if (node.row) walk(node.row, `${where}/row:${node.row.t}`);
  };
  walk(tree.root, tree.root.t);
  for (const [index, fetch] of tree.data.entries()) for (const [argument, item] of Object.entries(fetch.args)) value(item, `data[${index}].${argument}`);
  return found;
}
const onlyKnownShapes = (tree: PageTree) => assert.deepEqual(unknownShapes(tree), []);

const childrenOf = (node: PageNode) => node.c as PageNode[];

test("the doc's leaderboard page compiles to its tree", () => {
  const result = compiled(LEADERBOARD, CONTEXT);
  assert.equal(result.tree.v, 1);
  assert.equal(result.tree.id, "index");
  assert.equal(result.tree.access, "member");
  assert.equal(result.tree.refresh, "live");
  assert.deepEqual(result.tree.data.map(fetch => fetch.name), ["week", "top"]);
  assert.deepEqual(result.tree.data[1]!.args, { limit: { lit: 25 } });
  assert.deepEqual(result.tree.methods, ["resetWeek"]);
  assert.deepEqual(result.tree.configKeys, ["weekStart"]);
  assert.match(result.tree.sourceHash, /^[0-9a-f]{16}$/);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(withoutHash(result.tree), snapshot("leaderboard"));
});

test("the doc's ticket page compiles to its tree", () => {
  const result = compiled(TICKETS, CONTEXT);
  assert.equal(result.tree.access, "guildAdmin");
  assert.deepEqual(result.tree.data.map(fetch => fetch.name), ["stats", "openTickets"]);
  assert.deepEqual(result.tree.methods, ["close"]);
  assert.deepEqual(result.tree.configKeys, []);
  // The template's Form carries the row in its args: {"args":{"id":{"row":["id"]}}}.
  const list = childrenOf(childrenOf(result.tree.root)[1]!)[0]!;
  assert.equal(list.t, "List");
  const form = childrenOf(list.row!).find(child => child.t === "Form")!;
  assert.deepEqual(form.p!.args, { args: { id: { row: ["id"] } } });
  assert.deepEqual(withoutHash(result.tree), snapshot("tickets"));
});

test("the same bot.data name and args is one fetch; other args are another", () => {
  const tree = compiled(page(`<Stat label="a" value={bot.data("top", { limit: 25 }).a} />
<Stat label="b" value={bot.data("top", { limit: 25 }).b} />
<Stat label="c" value={bot.data("top", { limit: 5 }).c} />`)).tree;
  assert.deepEqual(tree.data, [{ name: "top", args: { limit: { lit: 25 } } }, { name: "top", args: { limit: { lit: 5 } } }]);
  assert.deepEqual(childrenOf(tree.root).map(stat => stat.p!.value), [{ data: 0, path: ["a"] }, { data: 0, path: ["b"] }, { data: 1, path: ["c"] }]);
});

test("every component and prop in the doc compiles", () => {
  const source = page(`<Section title={config.weekStart} description="d" columns={3}>
  <Text tone="warning" size="lg" format="percent">{bot.data("x").rate}</Text>
  <Stat label="s" value={1} format="number" hint="h" />
  <Table of={bot.data("rows")} numbered empty="empty" limit={200} columns={[{ key: "a", label: "A", format: "date", align: "start" }]}>
    {(r) => <Button action={bot.method("m")} label="Act" args={{ id: r.id }} confirm="Sure?" tone="danger" />}
  </Table>
  <List of={bot.data("rows")} empty="none" limit={1}>{(r) => <Text>{r.a}</Text>}</List>
  <Chart of={bot.data("rows")} kind="line" x="a" y={["a", "b"]} label="c" format="number" />
  <Form action={bot.method("m")} submit="Go" confirm="Sure?" args={{ id: bot.data("rows")[0].id }}>
    <Field name="f" label="F" type="select" default="x" choices={[{ label: "X", value: "x" }]} min={0} max={10} multiline required />
  </Form>
  <Tabs><Tab title="T"><Image src="https://cdn.discordapp.com/a.png" alt="a" width={10} height={10} /><Settings fields={["weekStart"]} /></Tab></Tabs>
</Section>`);
  const tree = compiled(source, { config: ["weekStart"], methods: { m: {} } }).tree;
  assert.deepEqual(tree.methods, ["m"]);
  assert.deepEqual(tree.configKeys, ["weekStart"]);
});

test("missing required props say what the component needs", () => {
  assert.match(problem(`import { Page } from "@camel/ui";\nexport default (<Page />);\n`).message, /<Page> needs title=/);
  assert.match(problem(page(`<Table of={bot.data("rows")} />`)).message, /<Table> needs columns=/);
  assert.match(problem(page(`<Stat label="a" />`)).message, /<Stat> needs value=/);
  assert.match(problem(page(`<Button label="a" />`)).message, /<Button> needs action=/);
});

test("names are checked against the bot's config and described ui export", () => {
  assert.equal(problem(page(`<Stat label="x" value={bot.data("stats").open} />`), { data: { top: {} } }).message,
    "bot.data(\"stats\") isn't in ui.data (have: top)");
  assert.equal(problem(page(`<Button action={bot.method("closee")} label="x" />`), { methods: { close: {}, reopen: {} } }).message,
    "bot.method(\"closee\") isn't in ui.methods (have: close, reopen)");
  assert.equal(problem(page(`<Stat label="x" value={config.weeks} />`), { config: ["weekStart"] }).message,
    "config.weeks isn't in manifest.config (have: weekStart); add it to the manifest or use one of those");
});

test("data fields are checked against a declared output, and warned about without one", () => {
  const top = { output: { type: "array", items: { type: "object", properties: { user_id: {}, points: {} } } } };
  assert.equal(problem(page(`<Stat label="x" value={bot.data("top")[0].rank} />`), { data: { top } }).message,
    "\"rank\" isn't a field of bot.data(\"top\") (fields: user_id, points); add it to the data's output or use one of those");
  assert.equal(problem(page(`<Table of={bot.data("top")} columns={[{ key: "rank", label: "Rank" }]} />`), { data: { top } }).message,
    "\"rank\" isn't a field of bot.data(\"top\") (fields: user_id, points); add it to the data's output or use one of those");
  // The ticket page's template rows are checked against openTickets' output.
  assert.match(problem(TICKETS.replace("{t.title}", "{t.titel}"), CONTEXT).message, /"titel" isn't a field of bot\.data\("openTickets"\)/);
  // No output declared: a warning (a preview checks it), not a problem.
  const warned = compiled(page(`<Stat label="x" value={bot.data("top").rank} />`), { data: { top: {} } });
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0]!.message, /give bot\.data\("top"\) an output/);
});

test("expressions that compute are refused", () => {
  for (const body of [
    `<Stat label="x" value={bot.data("top").points / 2} />`,
    `<Stat label="x" value={bot.data("top").points > 0 ? 1 : 0} />`,
    `<Text>{bot.data("top").a && bot.data("top").b}</Text>`,
    `<Stat label="x" value={Math.max(1, 2)} />`,
    `<Stat label="x" value={bot.other("top")} />`,
    `<Text>{rows.map((row) => row.name)}</Text>`,
    `<Text>{value}</Text>`,
    `<Text>{"a".toUpperCase()}</Text>`,
  ]) assert.match(problem(page(body)).message, /expressions can't compute/, body);
  assert.match(problem(page("<Text>{`hi ${1}`}</Text>")).message, /template strings aren't allowed/);
});

test("only @camel/ui imports and export default belong at a page's top level", () => {
  const cases: Array<[string, RegExp]> = [
    [`import { useState } from "react";\nimport { Page } from "@camel/ui";\nexport default (<Page title="x" />);\n`, /pages import only from "@camel\/ui".*"react"/],
    [`import { Card, Page } from "@camel/ui";\nexport default (<Page title="x" />);\n`, /"Card" isn't part of @camel\/ui/],
    [`import { Page as P } from "@camel/ui";\nexport default (<P title="x" />);\n`, /without a second name \(no "as"\)/],
    [`import * as ui from "@camel/ui";\nexport default (<ui.Page title="x" />);\n`, /import the components by name/],
    [`import { Page } from "@camel/ui";\nconst x = 1;\nexport default (<Page title="x" />);\n`, /top level/],
    [`import { Page } from "./lib.ts";\nexport default (<Page title="x" />);\n`, /pages import only from "@camel\/ui"/],
    [`const x = 1;\n`, /top level/],
    [`import { Page } from "@camel/ui";\n`, /has no default export/],
  ];
  for (const [source, expected] of cases) assert.match(problem(source).message, expected, source);
});

test("only @camel/ui components and their props can be written", () => {
  const cases: Array<[string, RegExp]> = [
    [`<div>hi</div>`, /only @camel\/ui components can be used here; <div> → use Section or Text/],
    [`<Card />`, /only @camel\/ui components can be used here; Card isn't one/],
    [`<Stat label="a" value={1} colour="red" />`, /<Stat> takes label, value, format, hint; not "colour"/],
    [`<Text style="color: red">a</Text>`, /<Text> takes no style/],
    [`<Section className="row"><Text>a</Text></Section>`, /<Section> takes no className/],
    [`<Text dangerouslySetInnerHTML={{ __html: "a" }} />`, /<Text> takes no dangerouslySetInnerHTML/],
    [`<Stat {...props} />`, /spread props aren't allowed/],
    [`<Section columns={4}><Text>a</Text></Section>`, /columns is 1, 2 or 3/],
    [`<Text tone="loud">a</Text>`, /tone is one of/],
    [`<Table of={bot.data("rows")} columns={[]} />`, /columns is a list/],
    [`<Table of={bot.data("rows")} limit={201} columns={[{ key: "a", label: "A" }]} />`, /limit is a whole number from 1 to 200/],
    [`<Chart of={bot.data("rows")} kind="pie" x="a" y="b" />`, /kind is one of/],
    [`<Chart of={bot.data("rows")} kind="bar" x="a" y={["a", "b", "c", "d", "e"]} />`, /a chart has 4 series at most/],
    [`<Image src={1} alt="a" width={0} />`, /width is 1 or more/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body)).message, expected, body);
});

test("templates, Field, Tab and Page are only where they belong", () => {
  const cases: Array<[string, RegExp]> = [
    [`<Section>{(row) => <Text>{row.a}</Text>}</Section>`, /template is only a List's or Table's child/],
    [`<Field name="a" label="A" type="text" />`, /Field is only allowed inside a Form/],
    [`<Tab title="T"><Text>a</Text></Tab>`, /Tab is only allowed inside Tabs/],
    [`<Tabs><Text>a</Text></Tabs>`, /Tabs holds only Tab/],
    [`<Page title="inner" />`, /Page must be the root and appear exactly once/],
    [`<Form action={bot.method("m")}><Stat label="a" value={1} /></Form>`, /Form holds only Field/],
    [`<List of={bot.data("rows")} />`, /<List> needs a \(row\) => <…> template/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body), { methods: { m: {} } }).message, expected, body);
});

test("a data fetch's args can hold config, but not the row or another fetch", () => {
  const list = page(`<List of={bot.data("rows")}>{(row) => <Stat label="a" value={bot.data("week", { id: row.id }).total} />}</List>`);
  assert.match(problem(list).message, /bot\.data's args can't use the row/);
  const nested = page(`<List of={bot.data("rows")}>{(row) => <Stat label="a" value={bot.data("week", { id: bot.data("rows")[0].id }).total} />}</List>`);
  assert.match(problem(nested).message, /bot\.data's args can't come from another data result/);
});

test("a table's actions column is its template, and keeps the row's values", () => {
  const tree = compiled(page(`<Table of={bot.data("rows")} columns={[{ key: "user_id", label: "User", format: "user" }]}>
    {(row) => <Button action={bot.method("m")} label="Boost" args={{ id: row.user_id }} />}
  </Table>`), { methods: { m: {} } }).tree;
  const table = childrenOf(tree.root)[0]!;
  assert.equal(table.t, "Table");
  assert.deepEqual(table.row, { t: "Button", p: { action: { lit: "m" }, label: { lit: "Boost" }, args: { args: { id: { row: ["user_id"] } } } } });
});

test("the size limits are transport bounds", () => {
  assert.match(problem("x".repeat(PAGE_LIMITS.sourceBytes + 1)).message, /64 KiB at most/);
  assert.match(problem(page(Array.from({ length: PAGE_LIMITS.nodes }, () => "<Text>a</Text>").join(""))).message, /components \(at most 600\)/);
  let deep = "<Text>a</Text>";
  for (let index = 0; index < PAGE_LIMITS.depth; index++) deep = `<Section>${deep}</Section>`;
  assert.match(problem(page(deep)).message, /nests more than 24 components deep/);
  const fetches = Array.from({ length: PAGE_LIMITS.fetches + 1 }, (_, index) => `<Stat label="a" value={bot.data("d${index}")} />`).join("");
  assert.match(problem(page(fetches)).message, /fetches 30 data entries at most/);
});

test("a page's path and text are the page's", () => {
  assert.equal(pageIdOf("ui/index.tsx"), "index");
  assert.equal(pageIdOf("ui/leaderboard-2.tsx"), "leaderboard-2");
  assert.equal(pageIdOf("ui/Board.tsx"), null);
  assert.equal(pageIdOf("pages/index.tsx"), null);
  assert.match(problem("export default null;", {}, "pages/index.tsx").message, /a page is ui\/<id>\.tsx/);
});

test("a .tsx file is a page, and only under ui/", () => {
  assert.equal(filePath("ui/index.tsx"), "ui/index.tsx");
  assert.equal(filePath("ui/leaderboard-2.tsx"), "ui/leaderboard-2.tsx");
  for (const path of ["pages/index.tsx", "ui/Page.tsx", "ui/x.jsx", "ui/inner/index.tsx", "src/ui/index.tsx"]) {
    assert.throws(() => filePath(path), path);
  }
  // ui/ holds pages only: another file there would be saved and left out of the bundle, so it is refused instead.
  for (const path of ["ui/helper.ts", "ui/data.json", "ui/notes.md", "ui/index.js"]) {
    assert.throws(() => filePath(path), `${path}: ui/ holds pages only`);
    assert.match((() => { try { filePath(path); return ""; } catch (error) { return (error as Error).message; } })(), /ui\/ holds pages only/);
  }
});

test("optional chaining and type arguments are refused, not dropped", () => {
  const cases: Array<[string, RegExp]> = [
    [`<Stat label="x" value={bot.data("a")?.x} />`, /optional chaining/],
    [`<Stat label="x" value={bot.data("a")?.[0]} />`, /optional chaining/],
    [`<Stat label="x" value={bot?.data("a")} />`, /optional chaining/],
    [`<Stat label="x" value={bot.data?.("a")} />`, /optional call/],
    [`<Stat label="x" value={config?.a} />`, /optional chaining/],
    [`<List of={bot.data("a")}>{(row) => <Text>{row?.x}</Text>}</List>`, /optional chaining/],
    [`<Stat label="x" value={bot.data<any>("a")} />`, /type arguments/],
    [`<Button action={bot.method<any>("m")} label="x" />`, /type arguments/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body)).message, expected, body);
});

test("a page nested too deep is a problem, not a crash", () => {
  const sections = page(`${"<Section>".repeat(100)}<Text>a</Text>${"</Section>".repeat(100)}`);
  assert.match(problem(sections).message, /nests more than 24 components deep/);
  // Deep enough to exhaust the parser's stack too: still a problem, never an exception.
  const huge = page(`${"<Section>".repeat(2000)}<Text>a</Text>${"</Section>".repeat(2000)}`);
  assert.doesNotThrow(() => compilePage("ui/index.tsx", huge));
  assert.equal(compilePage("ui/index.tsx", huge).ok, false);
  const parens = page(`<Stat label="x" value={${"(".repeat(100)}1${")".repeat(100)}} />`);
  assert.match(problem(parens).message, /parentheses nest more than 24 deep/);
  const lists = page(`<Settings fields={${"[".repeat(100)}${"]".repeat(100)}} />`);
  assert.match(problem(lists).message, /a literal nests more than 24 deep/);
  for (const source of [
    page(`<Stat label="x" value={${"(".repeat(3000)}1${")".repeat(3000)}} />`),
    page(`<Settings fields={${"[".repeat(3000)}${"]".repeat(3000)}} />`),
  ]) {
    assert.doesNotThrow(() => compilePage("ui/index.tsx", source));
    assert.equal(compilePage("ui/index.tsx", source).ok, false);
  }
});

test("prototype keys and fields are refused", () => {
  assert.match(problem(page(`<Stat label="x" value={{ __proto__: { x: 1 } }} />`)).message, /a key can't be "__proto__"/);
  assert.match(problem(page(`<Button action={bot.method("m")} label="x" args={{ constructor: 1 }} />`), { methods: { m: {} } }).message, /a key can't be "constructor"/);
  assert.match(problem(page(`<Stat label="x" value={{ prototype: 1 }} />`)).message, /a key can't be "prototype"/);
  assert.match(problem(page(`<List of={bot.data("a")}>{(row) => <Text>{row.__proto__.x}</Text>}</List>`)).message, /"__proto__" isn't a field a page can read/);
  assert.match(problem(page(`<Stat label="x" value={config.constructor} />`)).message, /"constructor" isn't a field a page can read/);
});

test("a template's row can't be bot or config, and templates don't nest", () => {
  assert.match(problem(page(`<List of={bot.data("a")}>{(config) => <Text>{config.x}</Text>}</List>`)).message, /a template's row can't be called config/);
  assert.match(problem(page(`<List of={bot.data("a")}>{(bot) => <Text>{bot.x}</Text>}</List>`)).message, /a template's row can't be called bot/);
  assert.match(problem(page(`<List of={bot.data("a")}>{(row) => <List of={bot.data("b")}>{(inner) => <Text>{inner.x}</Text>}</List>}</List>`)).message,
    /a List can't be inside a template/);
  assert.match(problem(page(`<Table of={bot.data("a")} columns={[{ key: "x", label: "X" }]}>{(row) => <Table of={bot.data("b")} columns={[{ key: "x", label: "X" }]} />}</Table>`)).message,
    /a Table can't be inside a template/);
});

test("a number is finite", () => {
  assert.match(problem(page(`<Stat label="x" value={1e999} />`)).message, /a number is finite/);
  assert.match(problem(page(`<Stat label="x" value={-1e999} />`)).message, /a number is finite/);
  assert.deepEqual((compiled(page(`<Stat label="x" value={1e308} />`)).tree.root.c![0] as PageNode).p!.value, { lit: 1e308 });
});

test("JSX text keeps its newlines and drops the indentation around them", () => {
  const tree = compiled(page(`<Section>
  <Text>
    Hello
    world
  </Text>
</Section>`)).tree;
  const text = childrenOf(childrenOf(tree.root)[0]!)[0]!;
  assert.deepEqual(text.c, [{ lit: "Hello\nworld" }]);
  // A comment in an expression is no child at all.
  assert.deepEqual(childrenOf(childrenOf(compiled(page(`<Section>{/* a note */}<Text>a</Text></Section>`)).tree.root)[0]!)[0]!.c, [{ lit: "a" }]);
});

// Kit 2 (docs/design/pages.md, "Kit 2"). The rule: the tree stays v 1 and only gains part names and optional props an
// old tab skips, so a page that uses nothing new compiles to the bytes it always did.

test("a page that uses nothing new compiles to the same bytes: no kit, no order", () => {
  assert.equal(bytesOf(compiled(LEADERBOARD, CONTEXT).tree), fixtureText("leaderboard.json"));
  assert.equal(bytesOf(compiled(TICKETS, CONTEXT).tree), fixtureText("tickets.json"));
  for (const source of [LEADERBOARD, TICKETS]) {
    const tree = compiled(source, CONTEXT).tree;
    assert.equal(tree.v, 1);
    assert.equal("kit" in tree, false);
    assert.equal("order" in tree, false);
    onlyKnownShapes(tree);
  }
});

test("the shape check itself: it names a node key or a value an old tab can't read", () => {
  const tree = compiled(page(`<Text>a</Text>`)).tree;
  onlyKnownShapes(tree);
  const text = childrenOf(tree.root)[0]!;
  assert.deepEqual(unknownShapes({ ...tree, root: { ...tree.root, c: [{ ...text, window: true } as unknown as PageNode] } }), [`Page/Text[0]: a node key "window"`]);
  assert.deepEqual(unknownShapes({ ...tree, root: { ...tree.root, c: [{ t: "Text", p: { tone: { when: 1 } as never } }] } }), ["Page/Text[0].tone: a value with when"]);
});

test("when: a part shows only while a value from data, config or the row is something", () => {
  const result = kit2("when");
  assert.equal(result.tree.v, 1);
  assert.equal(result.tree.kit, 2);
  sameBytes("when");
  onlyKnownShapes(result.tree);
  const section = childrenOf(result.tree.root)[0]!;
  assert.deepEqual(section.p!.when, { data: 0, path: ["raid"] });
  assert.deepEqual(childrenOf(result.tree.root)[1]!.p!.when, { config: "showQueue" });
  const cases: Array<[string, RegExp]> = [
    [`<Text when="yes">a</Text>`, /^when needs a value from data, config or the row: when=\{bot\.data\("name"\)\.field\} or when=\{row\.field\}\. To always show the part, leave when out\.$/],
    [`<Text when={true}>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when={1}>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when={bot.data("a").n > 0}>a</Text>`, /expressions can't compute/],
    [`<Tabs><Tab title="T" when={bot.data("a").on}><Text>a</Text></Tab></Tabs>`, /a Tab takes no when: tabs always show\. Put when on the parts inside the Tab\./],
    [`<Form action={bot.method("m")}><Field name="a" label="A" type="text" when={config.on} /></Form>`, /when on a Field works only inside a Button's window/],
    [`<Text when={config.on} when={config.off}>a</Text>`, /Text's when is written twice/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body), { methods: { m: {} } }).message, expected, body);
  assert.match(problem(page(`<Text>a</Text>`, `title="Test" when={config.on}`)).message, /<Page> takes no when: a page always shows\. Put when on the parts inside\./);
  // Tabs itself may come and go; a part's other props are told as before.
  assert.equal(compiled(page(`<Tabs when={config.on}><Tab title="T"><Text>a</Text></Tab></Tabs>`)).tree.kit, 2);
  assert.match(problem(page(`<Stat label="a" value={1} when={config.on} colour="red" />`)).message, /<Stat> takes label, value, format, hint; not "colour"/);
});

test("order: a Page's place among the bot's pages, a whole number from 0 to 999", () => {
  const result = kit2("order");
  sameBytes("order");
  onlyKnownShapes(result.tree);
  assert.equal(result.tree.order, 20);
  assert.equal(result.tree.kit, 2);
  assert.deepEqual(result.tree.root.p!.order, { lit: 20 });
  assert.equal(compiled(page(`<Text>a</Text>`, `title="Test" order={0}`)).tree.order, 0);
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order={1.5}`)).message, "order is a whole number from 0 to 999, written as order={10}; not 1.5");
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order="10"`)).message, "order is a whole number from 0 to 999, written as order={10}; not \"10\"");
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order={1000}`)).message, "order is a whole number from 0 to 999, written as order={10}; not 1000");
  for (const written of [`order={-1}`, `order`]) {
    assert.match(problem(page(`<Text>a</Text>`, `title="Test" ${written}`)).message, /order is a whole number from 0 to 999, written as order=\{10\}/, written);
  }
});

/** One part written inside a List's row, as the tree's JSON: what the spec's one-line trees are compared with. */
const inRow = (part: string) => {
  const tree = compiled(page(`<List of={bot.data("rows")}>{(row) => (<Section>${part}</Section>)}</List>`)).tree;
  onlyKnownShapes(tree);
  assert.equal(tree.kit, 2, part);
  return JSON.stringify(childrenOf(childrenOf(tree.root)[0]!.row!)[0]);
};

test("Person, Tag and DiscordLink compile to the trees the design gives, byte for byte", () => {
  for (const name of ["person", "person-time", "tag", "discord-link", "discord-link-name", "text-quote", "columns"]) {
    const result = kit2(name);
    sameBytes(name);
    onlyKnownShapes(result.tree);
    assert.equal(result.tree.v, 1, name);
    assert.equal(result.tree.kit, 2, name);
    assert.deepEqual(result.warnings, [], name);
  }
  assert.equal(inRow(`<Person name={row.name} avatar={row.avatar} detail={row.user_id} />`),
    `{"t":"Person","p":{"name":{"row":["name"]},"avatar":{"row":["avatar"]},"detail":{"row":["user_id"]}}}`);
  assert.equal(inRow(`<Tag text={row.status} tone={row.tone} />`), `{"t":"Tag","p":{"text":{"row":["status"]},"tone":{"row":["tone"]}}}`);
  assert.equal(inRow(`<DiscordLink channel={row.channel_id} message={row.message_id} label="Open the message" />`),
    `{"t":"DiscordLink","p":{"channel":{"row":["channel_id"]},"message":{"row":["message_id"]},"label":{"lit":"Open the message"}}}`);
  // The three small props: a time beside a Person's name, a Text that is someone's words, a link drawn as a mention.
  assert.equal(inRow(`<Person name={row.name} avatar={row.avatar} time={row.at} />`),
    `{"t":"Person","p":{"name":{"row":["name"]},"avatar":{"row":["avatar"]},"time":{"row":["at"]}}}`);
  assert.equal(inRow(`<Text quote>{row.text}</Text>`), `{"t":"Text","p":{"quote":{"lit":true}},"c":[{"row":["text"]}]}`);
  assert.equal(inRow(`<DiscordLink channel={row.channel_id} name={row.channel_name} />`),
    `{"t":"DiscordLink","p":{"channel":{"row":["channel_id"]},"name":{"row":["channel_name"]}}}`);
  assert.equal(inRow(`<DiscordLink channel={row.channel_id} name="alerts" />`), `{"t":"DiscordLink","p":{"channel":{"row":["channel_id"]},"name":{"lit":"alerts"}}}`);
  // One tree that uses all three is still only shapes an old tab reads.
  onlyKnownShapes(compiled(page(`<List of={bot.data("rows")}>{(row) => (
    <Section><Person name={row.name} time={row.at} /><Text quote>{row.text}</Text><DiscordLink user={row.user_id} name={row.name} /></Section>)}</List>`)).tree);
  // A page that writes none of them is the bytes it was (the same page, with and without the quote).
  const plain = compiled(page(`<Text>a</Text>`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(compiled(page(`<Text quote>a</Text>`)).tree.kit, 2);
});

test("Person, Tag and DiscordLink: what each needs, and what to write when it is missing", () => {
  const cases: Array<[string, RegExp]> = [
    [`<Person avatar={config.a} />`, /^<Person> needs name=a value \(text, config\.KEY, bot\.data\("name"\) or the row\)$/],
    [`<Person name="Ada"><Text>a</Text></Person>`, /<Person> holds no components; it is a leaf/],
    [`<Person name="Ada" time="now" />`, /^time needs a date from data or the row\. Write time=\{row\.at\}\.$/],
    [`<Person name="Ada" time={1700000000000} />`, /^time needs a date from data or the row\. Write time=\{row\.at\}\.$/],
    [`<Tag tone="warning" />`, /^<Tag> needs text=a value/],
    [`<Tag text="New" tone="pink" />`, /^tone is one of "default", "muted", "success", "warning", "danger"; not "pink"$/],
    [`<Tag text="New" tone={"loud"} />`, /^tone is one of "default", "muted", "success", "warning", "danger"; not "loud"$/],
    [`<Tag text="New">a</Tag>`, /text belongs inside <Text>…<\/Text>; <Tag> holds components/],
    [`<DiscordLink channel={config.c} />`, /^a DiscordLink needs a label or a name: label="Open the message", or name=\{row\.channel_name\} for a #mention$/],
    [`<DiscordLink channel={config.c} label="Open" name="general" />`, /^a DiscordLink has a label or a name, not both; keep name for a #mention or @mention, or label for a plain link$/],
    [`<DiscordLink channel={config.c} user={config.u} label="Open" />`, /^a DiscordLink goes to a channel or to a user, not both; write two DiscordLinks$/],
    [`<DiscordLink message={config.m} label="Open" />`, /^a DiscordLink's message needs its channel: add channel=\{row\.channel_id\}$/],
    [`<DiscordLink label="Open" />`, /^a DiscordLink needs channel=\{…\} \(and message=\{…\} for one message\) or user=\{…\}$/],
    [`<DiscordLink channel={config.c} label={config.words} />`, /^a DiscordLink's label is fixed words, in quotes: label="Open the message"\. For a name from data or the row, write name=\{row\.channel_name\}\.$/],
    [`<DiscordLink channel={config.c} name={5} />`, /^name is text, in quotes; not 5$/],
    [`<Text quote format="relative">a</Text>`, /^quote is for someone's words\. It takes no format\. Take format out\.$/],
    [`<Text quote={true}>a</Text>`, /^quote takes no value\. Write <Text quote>\.$/],
    [`<Text quote="yes">a</Text>`, /^quote takes no value\. Write <Text quote>\.$/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body)).message, expected, body);
  // A Person's time is a date from data, config or the row; the row is the usual one.
  assert.deepEqual(childrenOf(compiled(page(`<Person name="Ada" time={bot.data("a").at} />`)).tree.root)[0]!.p!.time, { data: 0, path: ["at"] });
  assert.deepEqual(childrenOf(compiled(page(`<Person name="Ada" time={config.since} />`)).tree.root)[0]!.p!.time, { config: "since" });
});

test("a page holds ids, never a web address: href, url, to and link are refused on any part", () => {
  const message = "a page can't hold a web address; use <DiscordLink> with ids: <DiscordLink channel={row.channel_id} message={row.message_id} label=\"Open the message\" />";
  assert.equal(problem(page(`<Text href="https://example.com">a</Text>`)).message, message);
  assert.equal(problem(page(`<DiscordLink url="https://discord.com/channels/1/2" label="Open" />`)).message, message);
  assert.equal(problem(page(`<Button action={bot.method("m")} label="Go" to="/somewhere" />`)).message, message);
  assert.equal(problem(page(`<Person name="Ada" link={config.site} />`)).message, message);
});

test("a Table column can be a person, a tag or a link into Discord: one kind a column", () => {
  const table = (columns: string, context: PageContext = {}) => compilePage("ui/index.tsx", page(`<Table of={bot.data("cases")} columns={${columns}} />`), context);
  const refused = (columns: string, context: PageContext = {}) => {
    const result = table(columns, context);
    if (result.ok) throw new Error(`compiled, and it should not have: ${columns}`);
    return result.problems[0]!.message;
  };
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "avatar", tag: "tone" }]`), "a column is one kind: avatar, tag or channel; not two. Make a second column.");
  assert.equal(refused(`[{ key: "name", label: "Member", tag: "tone", channel: "channel_id" }]`), "a column is one kind: avatar, tag or channel; not two. Make a second column.");
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "avatar", format: "user" }]`), "a column with avatar, tag or channel has no format; take format out");
  assert.equal(refused(`[{ key: "where", label: "Where", message: "message_id" }]`), "a column's message needs its channel: { key, label, channel: \"channel_id\", message: \"message_id\" }");
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: true }]`), "a column's avatar is a field's name, in quotes, like \"avatar\"; not true");
  assert.equal(refused(`[{ key: "status", label: "Status", tag: "" }]`), "a column's tag is a field's name, in quotes, like \"tone\"; not \"\"");
  assert.equal(refused(`[{ key: "name", label: "Member", href: "url" }]`), "a column is { key, label, format?, align?, avatar?, tag?, channel?, message? }; not \"href\"");
  assert.equal(refused(`["name"]`), "each column is { key, label, format?, align?, avatar?, tag?, channel?, message? }");
  // The new keys name fields of the row, so a declared output checks them as it checks `key`.
  const context: PageContext = { data: { cases: { output: { type: "array", items: { type: "object", properties: { name: {}, avatar: {}, status: {}, tone: {} } } } } } };
  const good = table(`[{ key: "name", label: "Member", avatar: "avatar" }, { key: "status", label: "Status", tag: "tone", align: "end" }]`, context);
  assert.equal(good.ok && good.tree.kit, 2);
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "picture" }]`, context),
    "\"picture\" isn't a field of bot.data(\"cases\") (fields: name, avatar, status, tone); add it to the data's output or use one of those");
  // Columns that use none of the new keys are the tree they were.
  const old = table(`[{ key: "name", label: "Member" }, { key: "status", label: "Status", format: "number", align: "end" }]`, context);
  assert.equal(old.ok && "kit" in old.tree, false);
});

const TITLE_PLACE = "title is for a Text inside a Button, or first in a Window. It is the window's title. For a heading on the page, write <Section title=\"…\">.";
/** A Button with something inside it: `confirm` is there unless a case is about leaving it out. */
const button = (inside: string, props = `confirm="Sure?"`) => page(`<Button action={bot.method("m")} label="Go" ${props}>${inside}</Button>`);
const textField = (name: string, more = "") => `<Field name="${name}" label="A" type="text" ${more}/>`;

test("a Button's children are its window: fields, a Person, lines of Text and one title", () => {
  for (const name of ["button-window", "field-when"]) {
    const result = kit2(name);
    sameBytes(name);
    onlyKnownShapes(result.tree);
    assert.equal(result.tree.v, 1, name);
    assert.equal(result.tree.kit, 2, name);
    assert.deepEqual(result.warnings, [], name);
  }
  // The design's own tree for a Button with a title and a field, byte for byte.
  assert.equal(inRow(`<Button action={bot.method("moderation_act")} label="Ban" tone="danger"
      confirm="They can't join again until the ban is lifted." args={{ user: row.user_id, what: "ban" }}>
      <Text title>Ban {row.name}?</Text>
      <Field name="reason" label="Reason" type="text" multiline max={500} />
    </Button>`),
    `{"t":"Button","p":{"action":{"lit":"moderation_act"},"label":{"lit":"Ban"},"tone":{"lit":"danger"},"confirm":{"lit":"They can't join again until the ban is lifted."},` +
    `"args":{"args":{"user":{"row":["user_id"]},"what":{"lit":"ban"}}}},"c":[{"t":"Text","p":{"title":{"lit":true}},"c":[{"lit":"Ban "},{"row":["name"]},{"lit":"?"}]},` +
    `{"t":"Field","p":{"name":{"lit":"reason"},"label":{"lit":"Reason"},"type":{"lit":"text"},"multiline":{"lit":true},"max":{"lit":500}}}]}`);
  // Fields alone are a window: they are the Button's `c`, and the tree says kit 2.
  const asked = compiled(button(textField("why") + `<Field name="tell" label="Tell them" type="boolean" default={true} />`)).tree;
  assert.equal(asked.kit, 2);
  assert.deepEqual(childrenOf(childrenOf(asked.root)[0]!).map(part => part.t), ["Field", "Field"]);
  // A line in the window may read data: the page asks for it when the window opens.
  const line = compiled(button(`<Text>{bot.data("line").words}</Text><Person name={bot.data("who").name} />`)).tree;
  assert.deepEqual(line.data.map(fetch => fetch.name), ["line", "who"]);
  onlyKnownShapes(line);
  // A Button with nothing inside is the tree it was.
  const plain = compiled(page(`<Button action={bot.method("m")} label="Go" confirm="Sure?" />`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(childrenOf(plain.root)[0]), `{"t":"Button","p":{"action":{"lit":"m"},"label":{"lit":"Go"},"confirm":{"lit":"Sure?"}}}`);
});

test("a Button's window: what it may hold, and what to write when it may not", () => {
  const needsConfirm = `a Button with parts inside needs confirm: add confirm="…", one sentence that says what happens`;
  const cases: Array<[string, string]> = [
    [button(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]} />`), "a Button's window holds Field, Person and Text; put <Table> on the page or in a Window"],
    [button(`<Section><Text>a</Text></Section>`), "a Button's window holds Field, Person and Text; put <Section> on the page or in a Window"],
    [button(`<Button action={bot.method("m")} label="Again" />`), "a Button's window holds Field, Person and Text; put <Button> on the page or in a Window"],
    [button(`<Tag text="New" />`), "a Button's window holds Field, Person and Text; put <Tag> on the page or in a Window"],
    [page(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]}>{(row) => (
      <Button action={bot.method("m")} label="Go" confirm="Sure?"><List of={bot.data("more")}>{(item) => <Text>{item.a}</Text>}</List></Button>)}</Table>`),
      "a Button's window holds Field, Person and Text; put <List> on the page or in a Window"],
    [button(textField("a"), ``), needsConfirm],
    [button(textField("a"), `confirm=""`), needsConfirm],
    [button(`<Text title>Sure?</Text>`, `tone="danger"`), needsConfirm],
    [button(["a", "b", "c", "d", "e", "f"].map(name => textField(name)).join("")), "a Button's window has 5 fields at most; not 6. Ask for less, or use a Form on the page."],
    [button(`<Text>a</Text>`.repeat(9)), "a Button's window holds 8 parts at most; not 9. Put the rest on the page or in a Window."],
    [button(textField("id"), `confirm="Sure?" args={{ id: config.a }}`),
      `the field "id" has the name of one of the Button's args, and args win: the field would never be sent. Give the field another name.`],
    [button(textField("a") + textField("a")), `two fields in one window are named "a"; give each its own name`],
    [button(`<Text title>One</Text><Text title>Two</Text>`), "a Button's window has one title; make the second a plain <Text>"],
    [button(`<Text title tone="danger">Ban?</Text>`), "a title Text takes no tone: the window styles its title. Take tone out."],
    [button(`<Text title size="lg">Ban?</Text>`), "a title Text takes no size: the window styles its title. Take size out."],
    [button(`<Text title format="relative">{config.at}</Text>`), "a title Text takes no format: the window styles its title. Take format out."],
    [button(`<Text quote title>Ban?</Text>`), "a title Text takes no quote: the window styles its title. Take quote out."],
    [button(`<Text title />`), "a title Text needs its words: <Text title>Ban {row.name}?</Text>"],
    [button(`<Text title={true}>Ban?</Text>`), "title takes no value. Write <Text title>."],
    [button(`Ban them?`), "text belongs inside <Text>…</Text>; <Button> holds components"],
    [button(`{config.line}`), "a value belongs inside <Text>…</Text>; <Button> holds components"],
    // The title is a window's: on the page a heading is a Section's.
    [page(`<Text title>Members</Text>`), TITLE_PLACE],
    [page(`<Section><Text title>Members</Text></Section>`), TITLE_PLACE],
    [page(`<List of={bot.data("rows")}>{(row) => <Text title>{row.name}</Text>}</List>`), TITLE_PLACE],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
  // Five fields and eight parts are the most, and they compile.
  compiled(button(["a", "b", "c", "d", "e"].map(name => textField(name)).join("") + `<Text title>T</Text><Text>a</Text><Person name="Ada" />`));
  // A field may be named like another Button's arg, or like a field in another Button's window.
  compiled(page(`<Button action={bot.method("m")} label="One" confirm="Sure?" args={{ id: config.a }}>${textField("why")}</Button>
    <Button action={bot.method("m")} label="Two" confirm="Sure?" args={{ why: config.a }}>${textField("id")}${textField("note")}</Button>`));
});

test("max on a text Field is the most characters: a whole number from 1 to 4,000", () => {
  const form = (field: string) => page(`<Form action={bot.method("m")}>${field}</Form>`);
  for (const max of [0, 4001, 1.5, -3]) {
    const expected = `max on a text Field is the most characters: a whole number from 1 to 4,000; not ${max}`;
    assert.equal(problem(button(textField("a", `max={${max}} `))).message, expected);
    assert.equal(problem(form(textField("a", `max={${max}} `))).message, expected);
  }
  // It is no new shape, so a Form that uses it is the tree it was: no kit.
  const tree = compiled(form(textField("a", `max={4000} `))).tree;
  assert.equal("kit" in tree, false);
  assert.deepEqual(childrenOf(childrenOf(tree.root)[0]!)[0]!.p!.max, { lit: 4000 });
  assert.equal(compiled(form(textField("a", `max={1} `))).ok, true);
  // On a number Field `max` is the largest number, as before.
  assert.equal(compiled(form(`<Field name="n" label="N" type="number" min={0.5} max={9000.5} />`)).ok, true);
});

test("when on a Field: only in a Button's window, read from the row or config, never on a must", () => {
  const inList = (field: string) => page(`<List of={bot.data("rows")}>{(row) => (
    <Button action={bot.method("m")} label="Go" confirm="Sure?">${field}</Button>)}</List>`);
  const tree = compiled(inList(`<Field name="strike" label="Give a strike" type="boolean" default={true} when={row.gives_strike} />
    <Field name="note" label="Note" type="text" when={config.keepNotes} required={false} />`)).tree;
  onlyKnownShapes(tree);
  const fields = childrenOf(childrenOf(tree.root)[0]!.row!);
  assert.equal(JSON.stringify(fields[0]),
    `{"t":"Field","p":{"name":{"lit":"strike"},"label":{"lit":"Give a strike"},"type":{"lit":"boolean"},"default":{"lit":true},"when":{"row":["gives_strike"]}}}`);
  assert.deepEqual(fields[1]!.p!.when, { config: "keepNotes" });
  const cases: Array<[string, string]> = [
    [inList(`<Field name="a" label="A" type="text" when={bot.data("rules").strikes} />`),
      "a Field's when reads the row or config, not bot.data: the window must know it the moment it opens. Return the yes or no in the row, like when={row.gives_strike}."],
    [inList(`<Field name="a" label="A" type="text" when={row.on} required />`), "a Field that can be hidden can't be required; check it in the method"],
    [inList(`<Field name="a" label="A" type="text" required={true} when={row.on} />`), "a Field that can be hidden can't be required; check it in the method"],
    [inList(`<Field name="a" label="A" type="text" when="yes" />`), "when needs a value from data, config or the row: when={bot.data(\"name\").field} or when={row.field}. To always show the part, leave when out."],
    [page(`<Form action={bot.method("m")}><Field name="a" label="A" type="text" when={config.on} /></Form>`),
      "when on a Field works only inside a Button's window; a Form shows every Field. Take when out, or put the Field in a Button."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
});

test("a red Button with no confirm compiles, with a warning that says what to add", () => {
  const warned = compiled(page(`<Button action={bot.method("m")} label="Wipe" tone="danger" />`));
  assert.deepEqual(warned.warnings.map(warning => warning.message), [`A red button asks first: add confirm="…", one sentence that says what happens.`]);
  assert.deepEqual([warned.warnings[0]!.path, warned.warnings[0]!.line], ["ui/index.tsx", 5]);
  assert.equal("kit" in warned.tree, false);
  assert.deepEqual(compiled(page(`<Button action={bot.method("m")} label="Wipe" tone="danger" confirm="Every score is cleared." />`)).warnings, []);
  assert.deepEqual(compiled(page(`<Button action={bot.method("m")} label="Save" />`)).warnings, []);
});

test("a Section with a tone is the info box: danger or warning, around Text, DiscordLink and Button", () => {
  const fixture = kit2("section-tone");
  sameBytes("section-tone");
  onlyKnownShapes(fixture.tree);
  assert.equal(fixture.tree.kit, 2);
  assert.deepEqual(fixture.warnings, []);
  // The design's raid block: tone is fixed words in the Section's p, where it was written.
  const raid = compiled(page(`<Section tone="danger" title="Possible raid" when={bot.data("moderation_overview").raid}>
      <Text>{bot.data("moderation_overview").raid.started_line}</Text>
      <Text>{bot.data("moderation_overview").raid.done_line}</Text>
      <Button action={bot.method("moderation_raid")} args={{ raid: bot.data("moderation_overview").raid.raid_id, what: "end" }} label="End raid mode" />
      <Button action={bot.method("moderation_raid")} args={{ raid: bot.data("moderation_overview").raid.raid_id, what: "ban" }} label="Ban the spam accounts" tone="danger" confirm="Their messages are deleted too." />
    </Section>`)).tree;
  const box = childrenOf(raid.root)[0]!;
  assert.equal(JSON.stringify(box.p), `{"tone":{"lit":"danger"},"title":{"lit":"Possible raid"},"when":{"data":0,"path":["raid"]}}`);
  assert.deepEqual(childrenOf(box).map(part => part.t), ["Text", "Text", "Button", "Button"]);
  assert.equal(raid.kit, 2);
  onlyKnownShapes(raid);
  // It sits on the page, in a Tab and in a plain Section. A Button in it keeps its own window. It may hold nothing but its words.
  const placed = compiled(page(`<Tabs><Tab title="Now"><Section tone="warning" title="Slow mode is on" description={config.slow_line} /></Tab></Tabs>
    <Section title="Safety"><Section tone={"danger"}><Button action={bot.method("m")} label="End" confirm="Sure?"><Text title>End it?</Text></Button></Section></Section>`)).tree;
  assert.equal(JSON.stringify(childrenOf(childrenOf(childrenOf(placed.root)[0]!)[0]!)[0]!.p),
    `{"tone":{"lit":"warning"},"title":{"lit":"Slow mode is on"},"description":{"config":"slow_line"}}`);
  assert.deepEqual(childrenOf(childrenOf(placed.root)[1]!)[0]!.p, { tone: { lit: "danger" } });
  // A Section without a tone is the bytes it was.
  const plain = compiled(page(`<Section title="Possible raid"><Text>a</Text></Section>`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(childrenOf(plain.root)[0]), `{"t":"Section","p":{"title":{"lit":"Possible raid"}},"c":[{"t":"Text","p":{},"c":[{"lit":"a"}]}]}`);

  const tone = `A Section's tone is "danger" or "warning".`;
  const holds = (part: string) => `A Section with a tone holds Text, DiscordLink and Button. Put <${part}> after the Section.`;
  const cases: Array<[string, string]> = [
    [page(`<Section tone="info"><Text>a</Text></Section>`), tone],
    [page(`<Section tone="success"><Text>a</Text></Section>`), tone],
    [page(`<Section tone={config.tone}><Text>a</Text></Section>`), tone],
    [page(`<Section tone={bot.data("overview").tone}><Text>a</Text></Section>`), tone],
    [page(`<Section tone><Text>a</Text></Section>`), tone],
    [page(`<Section tone="danger" columns={2}><Text>a</Text></Section>`), "A Section with a tone has no columns. Take columns out."],
    [page(`<Section columns={1} tone="warning"><Text>a</Text></Section>`), "A Section with a tone has no columns. Take columns out."],
    [page(`<Section tone="warning"><Text>a</Text><Stat label="A" value={config.a} /></Section>`), holds("Stat")],
    [page(`<Section tone="warning"><Section><Text>a</Text></Section></Section>`), holds("Section")],
    [page(`<Section tone="danger"><Tag text="New" /></Section>`), holds("Tag")],
    [page(`<Section tone="danger"><Person name="Ada" /></Section>`), holds("Person")],
    [page(`<Section tone="danger"><Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]} /></Section>`), holds("Table")],
    // A fact is a Section, so it has no place in the box either.
    [page(`<Section tone="danger"><Section title="Joined" fact><Text>a</Text></Section></Section>`), holds("Section")],
    [page(`<List of={bot.data("rows")}>{(row) => <Section tone="danger"><Text>{row.a}</Text></Section>}</List>`),
      "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text."],
    [page(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]}>{(row) => <Section tone="warning"><Text>{row.a}</Text></Section>}</Table>`),
      "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
});

test("a fact is a Section with a title over one part: a Text, Tag, DiscordLink or Person", () => {
  const fixture = kit2("section-fact");
  sameBytes("section-fact");
  onlyKnownShapes(fixture.tree);
  assert.equal(fixture.tree.kit, 2);
  assert.deepEqual(fixture.warnings, []);
  // fact is `{ "lit": true }` beside the title; the one part is the Section's child, as any child.
  const joined = compiled(page(`<Section title="Joined" fact><Text format="date">{bot.data("person").joined_at}</Text></Section>`)).tree;
  assert.equal(JSON.stringify(childrenOf(joined.root)[0]),
    `{"t":"Section","p":{"title":{"lit":"Joined"},"fact":{"lit":true}},"c":[{"t":"Text","p":{"format":{"lit":"date"}},"c":[{"data":0,"path":["joined_at"]}]}]}`);
  assert.equal(joined.kit, 2);
  // In a List's row, with when, and with a title that is a value.
  assert.equal(inRow(`<Section title={row.label} fact when={row.value}><Text>{row.value}</Text></Section>`),
    `{"t":"Section","p":{"title":{"row":["label"]},"fact":{"lit":true},"when":{"row":["value"]}},"c":[{"t":"Text","p":{},"c":[{"row":["value"]}]}]}`);
  // Facts in a Section with columns, and a fact that is a sentence in one with columns={1}.
  const record = compiled(page(`<Section title="Record" columns={3}>
      <Section title="Status" fact><Tag text={bot.data("person").status} /></Section>
      <Section title="Last seen in" fact><DiscordLink channel={bot.data("person").channel_id} name={bot.data("person").channel_name} /></Section>
      <Section title="Invited by" fact><Person name={bot.data("person").inviter} /></Section>
    </Section>
    <Section columns={1}><Section title="Reason" fact when={bot.data("person").reason}><Text>{bot.data("person").reason}</Text></Section></Section>`)).tree;
  onlyKnownShapes(record);
  assert.deepEqual(childrenOf(childrenOf(record.root)[0]!).map(fact => [fact.p!.fact, childrenOf(fact)[0]!.t]),
    [[{ lit: true }, "Tag"], [{ lit: true }, "DiscordLink"], [{ lit: true }, "Person"]]);
  assert.deepEqual(childrenOf(record.root)[1]!.p, { columns: { lit: 1 } });
  // A Section without fact is the bytes it was.
  const plain = compiled(page(`<Section title="Joined"><Text>a</Text></Section>`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(childrenOf(plain.root)[0]), `{"t":"Section","p":{"title":{"lit":"Joined"}},"c":[{"t":"Text","p":{},"c":[{"lit":"a"}]}]}`);

  const noValue = `fact takes no value. Write <Section title="Joined" fact>.`;
  const noTitle = `A fact needs a title. It is the label: <Section title="Joined" fact>.`;
  const onePart = "A fact holds one part. For more, use a Section without fact.";
  const kinds = "A fact holds a Text, Tag, DiscordLink or Person. A Button goes after the fact, not in it.";
  const cases: Array<[string, string]> = [
    [page(`<Section title="Joined" fact={true}><Text>a</Text></Section>`), noValue],
    [page(`<Section title="Joined" fact="yes"><Text>a</Text></Section>`), noValue],
    [page(`<Section title="Joined" fact={bot.data("person").on}><Text>a</Text></Section>`), noValue],
    [page(`<Section fact><Text>a</Text></Section>`), noTitle],
    [page(`<Section title="" fact><Text>a</Text></Section>`), noTitle],
    [page(`<Section title="Joined" fact />`), onePart],
    [page(`<Section title="Joined" fact></Section>`), onePart],
    [page(`<Section title="Joined" fact><Text>a</Text><Text>b</Text></Section>`), onePart],
    [page(`<Section title="Joined" fact><Text>a</Text><Tag text="New" /></Section>`), onePart],
    [page(`<Section title="Joined" fact><Button action={bot.method("m")} label="Go" /></Section>`), kinds],
    [page(`<Section title="Joined" fact><Text>a</Text><Button action={bot.method("m")} label="Go" /></Section>`), kinds],
    [page(`<Section title="Joined" fact><Stat label="A" value={config.a} /></Section>`), kinds],
    [page(`<Section title="Joined" fact><Section title="Inner" fact><Text>a</Text></Section></Section>`), kinds],
    [page(`<Section title="Joined" fact columns={2}><Text>a</Text></Section>`), "A fact has no columns. Put the facts in a Section with columns."],
    [page(`<Section title="Joined" columns={1} fact><Text>a</Text></Section>`), "A fact has no columns. Put the facts in a Section with columns."],
    [page(`<Section title="Joined" fact tone="danger"><Text>a</Text></Section>`), "A fact has no tone. Put the tone on the Text inside."],
    [page(`<Section title="Joined" tone="warning" fact><Text>a</Text></Section>`), "A fact has no tone. Put the tone on the Text inside."],
    [page(`<Section title="Joined" description="When they came" fact><Text>a</Text></Section>`), "A fact is a title and one part. Leave description out."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
});

test("a Table or List with paged, search or filters keeps its own fetch, with the first state written in", () => {
  const fixture = kit2("list-controls");
  sameBytes("list-controls");
  onlyKnownShapes(fixture.tree);
  assert.equal(fixture.tree.kit, 2);
  assert.deepEqual(fixture.warnings, []);
  const [table, list, notes] = childrenOf(fixture.tree.root) as [PageNode, PageNode, PageNode];
  // 5.2: the props where they were written, and the fetch with each filter's first choice, page one and the rows on a page.
  assert.deepEqual(Object.keys(table.p!), ["of", "paged", "limit", "search", "filters", "columns", "empty"]);
  assert.equal(JSON.stringify([table.p!.of, table.p!.paged, table.p!.limit, table.p!.search]),
    `[{"data":0,"path":["rows"]},{"lit":true},{"lit":10},{"lit":"Search by name, id or case number"}]`);
  assert.equal(JSON.stringify(fixture.tree.data[0]),
    `{"name":"moderation_cases","args":{"view":{"lit":"all"},"what":{"lit":"all"},"page":{"lit":1},"limit":{"lit":10}}}`);
  // A paged list that wrote no limit gets 25, on the part and in the fetch. The same name and args above it is another fetch.
  assert.equal(PAGE_LIMITS.pageRows, 25);
  assert.equal(JSON.stringify(list.p), `{"of":{"data":1,"path":["rows"]},"paged":{"lit":true},"empty":{"lit":"No cases yet"},"limit":{"lit":25}}`);
  assert.equal(JSON.stringify(fixture.tree.data[1]), `{"name":"moderation_cases","args":{"view":{"lit":"all"},"page":{"lit":1},"limit":{"lit":25}}}`);
  // Not paged: the filter's first choice goes in, q is sent only once someone types, and no limit is written (50 stays the default).
  assert.deepEqual(Object.keys(notes.p!), ["of", "search", "filters", "empty"]);
  assert.equal(JSON.stringify(fixture.tree.data[2]), `{"name":"notes","args":{"kind":{"lit":"all"}}}`);
  assert.equal(PAGE_LIMITS.rowsDefault, 50);

  const columns = `columns={[{ key: "name", label: "Name" }]}`;
  // Search alone leaves the args as they were written, and the part with no limit. A hint of 60 characters is the longest.
  const searched = compiled(page(`<Table of={bot.data("people", { team: config.team })} search="Search by name" ${columns} />`)).tree;
  assert.equal(JSON.stringify(searched.data), `[{"name":"people","args":{"team":{"config":"team"}}}]`);
  assert.equal(JSON.stringify(childrenOf(searched.root)[0]!.p), `{"of":{"data":0,"path":[]},"search":{"lit":"Search by name"},"columns":{"lit":[{"key":"name","label":"Name"}]}}`);
  assert.equal(searched.kit, 2);
  assert.equal(compiled(page(`<Table of={bot.data("people")} search="${"a".repeat(60)}" ${columns} />`)).tree.kit, 2);
  // Two filters, the first choice of one a number: what the page wrote stays first, then the filters, then page and limit.
  const picked = compiled(page(`<List of={bot.data("log", { team: config.team }).rows} paged limit={50} filters={[
      { name: "days", label: "Days", choices: [{ label: "A week", value: 7 }, { label: "A month", value: 30 }] },
      { name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Joins", value: "join" }] }]}>{(row) => <Text>{row.line}</Text>}</List>`)).tree;
  assert.equal(JSON.stringify(picked.data),
    `[{"name":"log","args":{"team":{"config":"team"},"days":{"lit":7},"kind":{"lit":"all"},"page":{"lit":1},"limit":{"lit":50}}}]`);
  assert.deepEqual(Object.keys(childrenOf(picked.root)[0]!.p!), ["of", "paged", "limit", "filters"]);
  onlyKnownShapes(picked);
  // A list with controls is not merged with a twin, before it or after it. Parts without controls share one fetch as before.
  const twins = compiled(page(`<Stat label="n" value={bot.data("cases").total} />
<Table of={bot.data("cases").rows} paged ${columns} />
<Stat label="m" value={bot.data("cases").total} />
<List of={bot.data("cases").rows} paged>{(row) => <Text>{row.name}</Text>}</List>
<List of={bot.data("cases").rows} search="Find">{(row) => <Text>{row.name}</Text>}</List>
<List of={bot.data("cases").rows}>{(row) => <Text>{row.name}</Text>}</List>`)).tree;
  assert.equal(JSON.stringify(twins.data),
    `[{"name":"cases","args":{}},{"name":"cases","args":{"page":{"lit":1},"limit":{"lit":25}}},{"name":"cases","args":{"page":{"lit":1},"limit":{"lit":25}}},{"name":"cases","args":{}}]`);
  assert.deepEqual(childrenOf(twins.root).map(part => {
    const read = part.p!.value ?? part.p!.of;
    return read && "data" in read ? read.data : undefined;
  }), [0, 1, 0, 2, 3, 0]);
  onlyKnownShapes(twins);
  // A Table with none of them is the bytes it was, merged as before, and q, page and limit are args like any other there.
  const plain = compiled(page(`<Stat label="n" value={bot.data("cases").total} />
<Table of={bot.data("cases").rows} limit={10} ${columns} />
<Table of={bot.data("cases", { q: "a", page: 2, limit: 5 })} ${columns} />`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(plain.data), `[{"name":"cases","args":{}},{"name":"cases","args":{"q":{"lit":"a"},"page":{"lit":2},"limit":{"lit":5}}}]`);
  assert.equal(JSON.stringify(childrenOf(plain.root)[1]!.p), `{"of":{"data":0,"path":["rows"]},"limit":{"lit":10},"columns":{"lit":[{"key":"name","label":"Name"}]}}`);
});

test("what a list's controls refuse, each with what to write", () => {
  const columns = `columns={[{ key: "name", label: "Name" }]}`;
  const rows = `bot.data("cases").rows`;
  const table = (props: string, of = rows) => page(`<Table of={${of}} ${props} ${columns} />`);
  const list = (props: string, of = rows) => page(`<List of={${of}} ${props}>{(row) => <Text>{row.name}</Text>}</List>`);
  const two = `[{ label: "All", value: "all" }, { label: "Mine", value: "mine" }]`;
  const filter = (name: string, choices = two) => `{ name: ${JSON.stringify(name)}, label: "Kind", choices: ${choices} }`;
  const many = (count: number) => `[${Array.from({ length: count }, (_, index) => `{ label: "Choice ${index}", value: ${index} }`).join(", ")}]`;
  const filtersList = `filters is a list like [{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]`;
  const filtersFixed = `${filtersList}, written out on the page. It can't come from data, config or the row.`;
  const searchWords = `search is fixed words, in quotes: search="Search by name". They are the box's grey hint.`;
  const searchEmpty = `search needs its words: the box's grey hint, like search="Search by name". For no search box, leave search out.`;
  const plainName = (written: string) => `a filter's name is a plain name, like "kind": letters, digits and _ (up to 32, starting with a letter); not ${written}`;
  const notRows = (part: string) => `a paged ${part} reads .rows; return { rows, total } from the data handler, and end of with .rows, like of={bot.data("cases").rows}`;
  const sentName = (name: string) => `a filter can't be named "${name}": the page sends q, page and limit itself. Give it another name, like "kind".`;
  const kept = (part: string, sent: string) => `q, page and limit are names the page keeps for a ${part} with paged, search or filters. Take ${sent} out of bot.data's args, or give it another name.`;
  const elsewhere = (prop: string, part: string) => `${prop} is for a Table or a List: <${part}> takes no ${prop}. Put it on the Table or List that shows the rows.`;
  const tooFew = (count: number) => `a filter has 2 to 25 choices; "kind" has ${count}. Write at least two, like [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }], or take the filter out.`;
  const cases: Array<[string, string]> = [
    // paged is a flag, and a paged list reads `.rows` of what the handler returns.
    [table(`paged={true}`), "paged takes no value. Write <Table paged>."],
    [table(`paged="yes"`), "paged takes no value. Write <Table paged>."],
    [list(`paged={true}`), "paged takes no value. Write <List paged>."],
    [table(`paged`, `bot.data("cases")`), notRows("Table")],
    [list(`paged`, `bot.data("cases").list`), notRows("List")],
    [table(`paged`, `bot.data("cases").rows[0]`), notRows("Table")],
    [table(`paged`, `bot.data("cases").data.rows`), notRows("Table")],
    // A filter's name is the arg the handler gets the pick under.
    [table(`filters={[${filter("q")}]}`), sentName("q")],
    [table(`filters={[${filter("page")}]}`), sentName("page")],
    [list(`filters={[${filter("limit")}]}`), sentName("limit")],
    [table(`filters={[${filter("kind")}, ${filter("kind")}]}`), `two filters are named "kind"; give each its own name`],
    [table(`filters={[${filter("my kind")}]}`), plainName(`"my kind"`)],
    [table(`filters={[${filter("1st")}]}`), plainName(`"1st"`)],
    [table(`filters={[${filter("_kind")}]}`), plainName(`"_kind"`)],
    [table(`filters={[${filter("")}]}`), plainName(`""`)],
    [table(`filters={[${filter("a".repeat(33))}]}`), plainName(`"${"a".repeat(33)}"`)],
    [table(`filters={[{ name: 5, label: "Kind", choices: ${two} }]}`), plainName("5")],
    [table(`filters={[{ label: "Kind", choices: ${two} }]}`), `each filter needs a name, like name: "kind". The data handler gets the pick under it.`],
    [table(`filters={[${filter("constructor")}]}`), `a filter can't be named "constructor". Give it another name, like "kind".`],
    [table(`filters={[${filter("view")}]}`, `bot.data("cases", { view: "all" }).rows`),
      `the filter "view" is also written in bot.data's args, and the filter's pick is what the page sends. Take view out of the args, or give the filter another name.`],
    [list(`filters={[${filter("kind")}, ${filter("view")}]}`, `bot.data("cases", { view: config.view })`),
      `the filter "view" is also written in bot.data's args, and the filter's pick is what the page sends. Take view out of the args, or give the filter another name.`],
    // One to four filters, each with 2 to 25 choices, written out on the page.
    [table(`filters={[${["a", "b", "c", "d", "e"].map(name => filter(name)).join(", ")}]}`), "a list has 4 filters at most; not 5. Take one out, or make two of them one filter."],
    [table(`filters={[]}`), filtersList],
    [table(`filters`), filtersList],
    [table(`filters="kind"`), filtersList],
    [table(`filters={["kind"]}`), "each filter is { name, label, choices }"],
    [table(`filters={bot.data("kinds")}`), filtersFixed],
    [table(`filters={config.filters}`), filtersFixed],
    [table(`filters={[${filter("kind", `[{ label: "All", value: "all" }]`)}]}`), tooFew(1)],
    [table(`filters={[${filter("kind", "[]")}]}`), tooFew(0)],
    [table(`filters={[${filter("kind", many(26))}]}`), `a filter has 2 to 25 choices; "kind" has 26. Keep the main ones, and let search find the rest.`],
    [table(`filters={[{ name: "kind", label: "Kind" }]}`), `a filter's choices is a list like [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }]`],
    [table(`filters={[${filter("kind", `[{ label: "All", value: "all", tone: "muted" }, { label: "Mine", value: "mine" }]`)}]}`), `a choice is { label, value }; not "tone"`],
    [table(`filters={[${filter("kind", `[{ label: "All", value: true }, { label: "Mine", value: "mine" }]`)}]}`), "a choice's value is text or a number"],
    [table(`filters={[{ name: "kind", label: "Kind", choices: ${two}, value: "all" }]}`), `a filter is { name, label, choices }; not "value"`],
    [table(`filters={[{ name: "kind", choices: ${two} }]}`), `a filter's label is text, in quotes, like "Kind"`],
    [table(`filters={[{ name: "kind", label: "", choices: ${two} }]}`), `a filter's label is text, in quotes, like "Kind"`],
    // search is the box's grey hint: fixed words, 1 to 60 characters.
    [table(`search="${"a".repeat(61)}"`), `search is the box's grey hint, 1 to 60 characters; this is 61. Write a short one, like search="Search by name".`],
    [table(`search=""`), searchEmpty],
    [table(`search="   "`), searchEmpty],
    [table(`search`), searchWords],
    [table(`search={5}`), searchWords],
    [table(`search={true}`), searchWords],
    [list(`search={config.hint}`), searchWords],
    [list(`search={bot.data("cases").hint}`), searchWords],
    // q, page and limit are the page's own names on such a list.
    [table(`paged`, `bot.data("cases", { limit: 10 }).rows`), "The page sends limit itself. Write limit={10} on the Table."],
    [list(`paged`, `bot.data("cases", { limit: 20 }).rows`), "The page sends limit itself. Write limit={20} on the List."],
    [table(`paged`, `bot.data("cases", { limit: config.rows }).rows`), "The page sends limit itself. Write limit={10} on the Table."],
    [table(`search="Find"`, `bot.data("cases", { q: "a" })`), kept("Table", "q")],
    [list(`paged`, `bot.data("cases", { page: 2 }).rows`), kept("List", "page")],
    [table(`search="Find"`, `bot.data("cases", { limit: 5 })`), kept("Table", "limit")],
    [table(`filters={[${filter("kind")}]}`, `bot.data("cases", { page: 1 })`), kept("Table", "page")],
    // And they are a list's: no other part takes them.
    [page(`<Chart of={bot.data("days")} kind="bar" x="day" y="points" paged />`), elsewhere("paged", "Chart")],
    [page(`<Section search="Find"><Text>a</Text></Section>`), elsewhere("search", "Section")],
    [page(`<Stat label="A" value={1} filters={[]} />`), elsewhere("filters", "Stat")],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
  // The most of each compiles: four filters, and one with 25 choices.
  const most = compiled(table(`filters={[${filter("a")}, ${filter("b")}, ${filter("c")}, ${filter("d", many(25))}]}`)).tree;
  assert.equal(JSON.stringify(most.data), `[{"name":"cases","args":{"a":{"lit":"all"},"b":{"lit":"all"},"c":{"lit":"all"},"d":{"lit":0}}}]`);
  assert.equal(PAGE_LIMITS.filters, 4);
  assert.equal(PAGE_LIMITS.filterChoices, 25);
  // A declared output without rows is the problem a missing field always was.
  const lists = { type: "array", items: { type: "object", properties: { name: {} } } };
  assert.match(problem(table(`paged`), { data: { cases: { output: { type: "object", properties: { list: lists } } } } }).message, /"rows" isn't a field of bot\.data\("cases"\)/);
});

test("a list's controls warn when the handler's input or output would not take them", () => {
  const rows = { type: "array", items: { type: "object", properties: { name: { type: "string" } } } };
  const output = { type: "object", properties: { rows, total: { type: "integer" } } };
  const input = (...names: string[]) => ({ type: "object", properties: Object.fromEntries(names.map(name => [name, {}])) });
  const all = input("view", "q", "what", "page", "limit");
  const source = page(`<Table of={bot.data("cases", { view: "all" }).rows} paged search="Search"
  filters={[{ name: "what", label: "What", choices: [{ label: "All", value: "all" }, { label: "Bans", value: "ban" }] }]}
  columns={[{ key: "name", label: "Name" }]} />`);
  const warnings = (context: PageContext, from = source) => compiled(from, context).warnings.map(warning => warning.message);
  // The runtime refuses an arg the input doesn't list, so the names the page sends are named, in the order it sends them.
  const unlisted = compiled(source, { data: { cases: { input: input("view"), output } } }).warnings;
  assert.deepEqual(unlisted.map(warning => warning.message),
    [`bot.data("cases")'s input doesn't list q, what, page, limit, which this Table sends: the call would be refused. Add them to the input's properties in ui.data, and leave them out of required.`]);
  assert.deepEqual([unlisted[0]!.path, unlisted[0]!.line], ["ui/index.tsx", 5]);
  assert.deepEqual(warnings({ data: { cases: { input: input("view", "what", "page", "limit"), output } } }),
    [`bot.data("cases")'s input doesn't list q, which this Table sends: the call would be refused. Add it to the input's properties in ui.data, and leave it out of required.`]);
  assert.equal(warnings({ data: { cases: { input: { type: "object" }, output } } }).length, 1);
  // All listed, rows a list and total a number (or left out): nothing to say.
  assert.deepEqual(warnings({ data: { cases: { input: all, output } } }), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows, total: { type: "number" } } } } } }), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows } } } } }), []);
  assert.deepEqual(warnings({ data: { cases: { output } } }), []);
  assert.deepEqual(warnings({}), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows: { type: "object", properties: {} }, total: { type: "integer" } } } } } }),
    [`a paged Table reads rows as a list: make rows { type: "array", items: {…} } in bot.data("cases")'s output`]);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows, total: { type: "string" } } } } } }),
    [`total is how many rows there are in all, a number: make total { type: "integer" } in bot.data("cases")'s output`]);
  // A list that is not paged sends what was typed and the filters' picks, and no page or limit.
  const notes = page(`<List of={bot.data("notes")} search="Search notes" filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}>{(row) => <Text>{row.text}</Text>}</List>`);
  assert.deepEqual(warnings({ data: { notes: { input: input(), output: { type: "array", items: { type: "object", properties: { text: {} } } } } } }, notes),
    [`bot.data("notes")'s input doesn't list q, kind, which this List sends: the call would be refused. Add them to the input's properties in ui.data, and leave them out of required.`]);
});
