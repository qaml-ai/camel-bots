// The pages compiler (docs/design/pages.md §1–§2): both example pages compile to their trees, and every construct the
// doc rejects gets the problem that says what to do instead. The trees are snapshots in tests/fixtures/pages/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { compilePage as rawCompilePage, pageIdOf, type PageProblem, type PageCompileResult, type PageContext } from "../src/shared/pages/compile.ts";
import { PAGE_ICONS, PAGE_LIMITS, type PageNode, type PageTree, type PageValue } from "../src/shared/pages/tree.ts";
import { ConfigSchemaSchema } from "../src/runtime/config-schema.ts";
/** All problems and warnings produced by this suite must be safe, structured refusal records. */
const diagnostics: PageProblem[] = [];
const compilePage: typeof rawCompilePage = (...args) => {
  const result = rawCompilePage(...args);
  for (const record of [...result.warnings, ...(!result.ok ? result.problems : [])]) {
    diagnostics.push(record);
    assert.ok(record.message.endsWith("."), record.message);
    assert.match(record.code, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/, record.message);
    assert.match(record.part, /^(?:[A-Z][A-Za-z0-9]{0,31}|other)$/, record.message);
    if (record.prop !== undefined) assert.match(record.prop, /^(?:[a-zA-Z][A-Za-z0-9]{0,31}|other)$/, record.message);
  }
  return result;
};

/** Sentence starts may be code, but sentence punctuation alone does not make a word code. */
function lowercaseSentenceStarts(message: string): string[] {
  return [...message.matchAll(/[.!?] +([a-z][^\s]*)/g)].flatMap(([, word]) => {
    const token = word!.replace(/[.,;:!?]+$/, "");
    const code = /^(?:row|bot|config|ui)$/.test(token) || /[().<"`]/.test(token) || /[=:[{]'/.test(token);
    return code ? [] : [token];
  });
}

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
    top: { access: "member", input: { type: "object", properties: { limit: { type: "integer" } } }, output: { type: "array", items: { type: "object", properties: { user_id: { type: "string" }, points: { type: "integer" } } } } },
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

function problem(source: string, context: PageContext = {}, path = "ui/index.tsx"): PageProblem {
  const result = compilePage(path, source, context);
  if (result.ok) throw new Error("compiled, and it should not have");
  return result.problems[0]!;
}

/** A page with every `@camel/ui` name imported, so a case writes only the component it is about. */
const page = (body: string, attributes = `title="Test"`) =>
  `import { Page, Section, Text, Stat, Table, List, Chart, Form, Field, Button, Tabs, Tab, Image, Settings, Person, Tag, DiscordLink, Window, Progress, Message, FieldList, Switch, bot, config } from "@camel/ui";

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
    {(r) => <Button action={bot.method("m")} label="Act" args={{ id: r.id }} confirm="Save these changes?" tone="danger" />}
  </Table>
  <List of={bot.data("rows")} empty="none" limit={1}>{(r) => <Text>{r.a}</Text>}</List>
  <Chart of={bot.data("rows")} kind="line" x="a" y={["a", "b"]} label="c" format="number" />
  <Form action={bot.method("m")} submit="Go" confirm="Save these changes?" args={{ id: bot.data("rows")[0].id }}>
    <Field name="f" label="F" type="select" default="x" choices={[{ label: "X", value: "x" }]} min={0} max={10} multiline required />
  </Form>
  <Tabs><Tab title="T"><Image src="https://cdn.discordapp.com/a.png" alt="a" width={10} height={10} /><Settings fields={["weekStart"]} /></Tab></Tabs>
</Section>`);
  const tree = compiled(source, { config: ["weekStart"], methods: { m: {} } }).tree;
  assert.deepEqual(tree.methods, ["m"]);
  assert.deepEqual(tree.configKeys, ["weekStart"]);
});

test("a page shows one Settings block at a time, with separate Tabs allowed", () => {
  const message = "a page shows one Settings block at a time. Put every setting this page needs in one <Settings fields={[…]} />, or move the other block into another Tab or onto its own page (ui/<id>.tsx).";
  const context: PageContext = { config: ["a", "b"] };
  const refused: Array<[string, number]> = [
    [`<Settings />
<Settings />`, 6],
    [`<Section><Settings /></Section>
<Section><Settings /></Section>`, 6],
    [`<Settings />
<Tabs><Tab title="A"><Settings /></Tab></Tabs>`, 6],
    [`<Tabs><Tab title="A"><Settings /></Tab></Tabs>
<Settings />`, 6],
    [`<Tabs><Tab title="A">
  <Settings />
  <Section><Settings /></Section>
</Tab></Tabs>`, 7],
    [`<Tabs><Tab title="A"><Settings /></Tab></Tabs>
<Tabs><Tab title="B"><Settings /></Tab></Tabs>`, 6],
    [`<Settings when={config.a} />
<Section when={config.b}><Settings /></Section>`, 6],
    [`<Tabs><Tab title="Outer"><Tabs>
  <Tab title="Inner"><Settings />
    <Settings /></Tab>
</Tabs></Tab></Tabs>`, 7],
    [`<Tabs><Tab title="Outer">
  <Settings />
  <Tabs><Tab title="Inner"><Settings /></Tab></Tabs>
</Tab></Tabs>`, 7],
    [`<Tabs><Tab title="Outer">
  <Tabs><Tab title="A"><Settings /></Tab></Tabs>
  <Tabs><Tab title="B"><Settings /></Tab></Tabs>
</Tab></Tabs>`, 7],
    [`<Tabs>
  <Tab title="A"><Settings /></Tab>
  <Tab title="B"><Settings />
    <Settings /></Tab>
</Tabs>`, 8],
    [`<Settings />
<Section>
  <Settings />
  <Settings />
</Section>`, 7],
    [`<List of={bot.data("rows")}>{(row) => <Settings />}</List>
<Settings />`, 6],
  ];
  for (const [body, line] of refused) {
    const found = problem(page(body), context);
    assert.equal(found.message, message, body);
    assert.equal(found.line, line, body);
  }
  for (const body of [
    `<Text>No settings</Text>`,
    `<Settings fields={["a", "b"]} />`,
    `<Section><Settings /></Section>`,
    `<Tabs>
  <Tab title="A"><Settings fields={["a"]} /></Tab>
  <Tab title="B"><Section><Settings fields={["b"]} /></Section></Tab>
</Tabs>`,
    `<Tabs>
  <Tab title="Outer A"><Tabs>
    <Tab title="Inner A"><Settings /></Tab>
    <Tab title="Inner B"><Settings /></Tab>
  </Tabs></Tab>
  <Tab title="Outer B"><Settings /></Tab>
</Tabs>`,
    `<Tabs>
  <Tab title="A"><Tabs><Tab title="Inner"><Settings /></Tab></Tabs></Tab>
  <Tab title="B"><Tabs><Tab title="Inner"><Settings /></Tab></Tabs></Tab>
</Tabs>`,
    `<Tabs><Tab title="A"><Text>No settings</Text></Tab></Tabs>
<Tabs><Tab title="B"><Settings /></Tab></Tabs>`,
  ]) compiled(page(body), context);
});

test("missing required props say what the component needs", () => {
  assert.match(problem(`import { Page } from "@camel/ui";\nexport default (<Page />);\n`).message, /<Page> needs title=/);
  assert.match(problem(page(`<Table of={bot.data("rows")} />`)).message, /<Table> needs columns=/);
  assert.match(problem(page(`<Stat label="a" />`)).message, /<Stat> needs value=/);
  assert.match(problem(page(`<Button label="a" />`)).message, /<Button> needs action=/);
});

test("names are checked against the bot's config and described ui export", () => {
  assert.equal(problem(page(`<Stat label="x" value={bot.data("stats").open} />`), { data: { top: {} } }).message,
    "bot.data(\"stats\") isn't in ui.data (have top). Declare the data in ui.data, or use one it declares, like bot.data(\"stats\").");
  assert.equal(problem(page(`<Button action={bot.method("closee")} label="x" />`), { methods: { close: {}, reopen: {} } }).message,
    "bot.method(\"closee\") isn't in ui.methods (have close, reopen). Declare the method in ui.methods, or use one it declares, like bot.method(\"save\").");
  assert.equal(problem(page(`<Stat label="x" value={config.weeks} />`), { config: ["weekStart"] }).message,
    "config.weeks isn't in manifest.config (have weekStart). Add it to the manifest or use one of those. For example, declare welcomeChannel and read config.welcomeChannel.");
});

test("data fields are checked against a declared output, and warned about without one", () => {
  const top = { output: { type: "array", items: { type: "object", properties: { user_id: {}, points: {} } } } };
  assert.equal(problem(page(`<Stat label="x" value={bot.data("top")[0].rank} />`), { data: { top } }).message,
    "\"rank\" isn't a field of bot.data(\"top\") (fields user_id, points). Add it to the data's output or use one of those. For example, return a name field and show <Text>{bot.data(\"people\")[0].name}</Text>.");
  assert.equal(problem(page(`<Table of={bot.data("top")} columns={[{ key: "rank", label: "Rank" }]} />`), { data: { top } }).message,
    "\"rank\" isn't a field of bot.data(\"top\") (fields user_id, points). Add it to the data's output or use one of those. For example, return a name field and show <Text>{bot.data(\"people\")[0].name}</Text>.");
  // The ticket page's template rows are checked against openTickets' output.
  assert.match(problem(TICKETS.replace("{t.title}", "{t.titel}"), CONTEXT).message, /"titel" isn't a field of bot\.data\("openTickets"\)/);
  // No output declared: a warning (a preview checks it), not a problem.
  const warned = compiled(page(`<Stat label="x" value={bot.data("top").rank} />`), { data: { top: {} } });
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0]!.message, /Give bot\.data\("top"\) an output/);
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
    [`import { Card, Page } from "@camel/ui";\nexport default (<Page title="x" />);\n`, /Write <Section title="Details">/],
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
    [`<div>hi</div>`, /only @camel\/ui components can be used here\. <div> → use Section or Text/],
    [`<Card />`, /Write <Section title="Details">/],
    [`<Stat label="a" value={1} colour="red" />`, /<Stat> takes label, value, format, hint, icon, unit, zone, not "colour"/],
    [`<Text style="color: red">a</Text>`, /<Text> takes no style/],
    [`<Section className="row"><Text>a</Text></Section>`, /<Section> takes no className/],
    [`<Text dangerouslySetInnerHTML={{ __html: "a" }} />`, /<Text> takes no dangerouslySetInnerHTML/],
    [`<Stat {...props} />`, /spread props aren't allowed/],
    [`<Section columns={5}><Text>a</Text></Section>`, /columns is 1, 2, 3 or 4/],
    [`<Text tone="loud">a</Text>`, /tone is one of/],
    [`<Table of={bot.data("rows")} columns={[]} />`, /columns is a list/],
    [`<Table of={bot.data("rows")} limit={201} columns={[{ key: "a", label: "A" }]} />`, /limit is a whole number from 1 to 200/],
    [`<Chart of={bot.data("rows")} kind="pie" x="a" y="b" />`, /Write kind="donut"/],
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
    [`<Form action={bot.method("m")}><Stat label="a" value={1} /></Form>`, /Form holds Fields, FieldLists, Submits, Text and live Text, Tag, Message or Modal parts/],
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
  const tree = compiled(page(`<Table of={bot.data("rows")} columns={[{ key: "user_id", label: "User" }]}>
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

test("a .tsx file is a page, and only under ui/", async () => {
  const { filePath } = await import("../src/api/bots.ts");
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
    assert.equal("activity" in tree, false);
    assert.equal("activity" in tree.root.p!, false);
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
    [`<Text when="yes">a</Text>`, /^when needs a value from data, config or the row\. Write when=\{bot\.data\("name"\)\.field\} or when=\{row\.field\}\. To always show the part, leave when out\.$/],
    [`<Text when={true}>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when={1}>a</Text>`, /when needs a value from data, config or the row/],
    [`<Text when={bot.data("a").n > 0}>a</Text>`, /expressions can't compute/],
    [`<Tabs><Tab title="T" when={bot.data("a").on}><Text>a</Text></Tab></Tabs>`, /a Tab takes no when\. Tabs always show\. Put when on the parts inside the Tab/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body), { methods: { m: {} } }).message, expected, body);
  assert.match(problem(page(`<Text>a</Text>`, `title="Test" when={config.on}`)).message, /<Page> takes no when\. A page always shows\. Put when on the parts inside/);
  // Tabs itself may come and go; a part's other props are told as before.
  assert.equal(compiled(page(`<Tabs when={config.on}><Tab title="T"><Text>a</Text></Tab></Tabs>`)).tree.kit, 2);
  assert.match(problem(page(`<Stat label="a" value={1} when={config.on} colour="red" />`)).message, /<Stat> takes label, value, format, hint, icon, unit, zone, not "colour"/);
});

test("order: a Page's place among the bot's pages, a whole number from 0 to 999", () => {
  const result = kit2("order");
  sameBytes("order");
  onlyKnownShapes(result.tree);
  assert.equal(result.tree.order, 20);
  // `order` alone is not kit 2: it only moves the page in the list.
  assert.equal("kit" in result.tree, false);
  assert.deepEqual(Object.keys(result.tree).slice(0, 5), ["v", "id", "title", "order", "access"]);
  assert.deepEqual(result.tree.root.p!.order, { lit: 20 });
  assert.equal(compiled(page(`<Text>a</Text>`, `title="Test" order={0}`)).tree.order, 0);
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order={1.5}`)).message, "order is a whole number from 0 to 999, written as order={10}, not 1.5.");
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order="10"`)).message, "order is a whole number from 0 to 999, written as order={10}, not \"10\".");
  assert.equal(problem(page(`<Text>a</Text>`, `title="Test" order={1000}`)).message, "order is a whole number from 0 to 999, written as order={10}, not 1000.");
  for (const written of [`order={-1}`, `order`]) {
    assert.match(problem(page(`<Text>a</Text>`, `title="Test" ${written}`)).message, /order is a whole number from 0 to 999, written as order=\{10\}/, written);
  }
});

test("activity marks the page that opens first in Discord and needs no kit", () => {
  for (const written of ["activity", "activity={true}"]) {
    const tree = compiled(page("<Text>a</Text>", `title="Test" ${written}`)).tree;
    assert.equal(tree.activity, true);
    assert.deepEqual(tree.root.p!.activity, { lit: true });
    assert.equal("kit" in tree, false);
    onlyKnownShapes(tree);
  }
  for (const [written, value] of [["activity={false}", "false"], ['activity="yes"', '"yes"'], ["activity={1}", "1"]] as const) {
    const refused = problem(page("<Text>a</Text>", `title="Test" ${written}`));
    assert.equal(refused.code, "page_activity");
    assert.equal(refused.message, `activity is written alone, <Page activity>, to open this page first in Discord. Take it out of the Page to leave it off, not ${value}.`);
  }
});

test("order alone does not make a page kit 2: a page from before that only gives its place is still drawn by an old tab", () => {
  // The doc's two pages from before kit 2, each with one part and the `when` it is given below.
  const pages: Array<[string, string, string, string]> = [
    [LEADERBOARD, "leaderboard.json", `<Section columns={2}`, `when={bot.data("week").players}`],
    [TICKETS, "tickets.json", `<Section title="Open tickets"`, `when={bot.data("stats").open}`],
  ];
  for (const [source, fixture, part, when] of pages) {
    const placed = source.replace("<Page title=", "<Page order={10} title=");
    assert.notEqual(placed, source, fixture);
    const tree = compiled(placed, CONTEXT).tree;
    assert.equal(tree.order, 10, fixture);
    assert.equal("kit" in tree, false, fixture);
    onlyKnownShapes(tree);
    // Take the order back out and the tree is the bytes it was: the place is all that was added.
    const { order, ...top } = tree;
    const { order: place, ...props } = tree.root.p!;
    assert.equal(order, 10);
    assert.deepEqual(place, { lit: 10 });
    assert.equal(bytesOf({ ...top, root: { ...tree.root, p: props } }), fixtureText(fixture), fixture);
    // The same page plus one kit 2 prop says kit 2, with or without the order.
    const shown = `${part} ${when}`;
    for (const written of [placed.replace(part, shown), source.replace(part, shown)]) {
      assert.equal(written.includes(shown), true, fixture);
      const both = compiled(written, CONTEXT).tree;
      assert.equal(both.kit, 2, fixture);
      assert.deepEqual(Object.keys(both).slice(0, 2), ["v", "kit"], fixture);
    }
    assert.equal(compiled(placed.replace(part, shown), CONTEXT).tree.order, 10, fixture);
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
    [`<Person avatar={config.a} />`, /^<Person> needs name=a value \(text, config\.KEY, bot\.data\("name"\) or the row\)\. For example, write name=/],
    [`<Person name="Ada"><Text>a</Text></Person>`, /<Person> holds no components\. It is a leaf/],
    [`<Person name="Ada" time="now" />`, /^time needs a date from data or the row\. Write time=\{row\.at\}\.$/],
    [`<Person name="Ada" time={1700000000000} />`, /^time needs a date from data or the row\. Write time=\{row\.at\}\.$/],
    [`<Tag tone="warning" />`, /^<Tag> needs text=a value/],
    [`<Tag text="New" tone="pink" />`, /^tone is one of "default", "muted", "success", "warning", "danger", not "pink"\. Write tone="default"\.$/],
    [`<Tag text="New" tone={"loud"} />`, /^tone is one of "default", "muted", "success", "warning", "danger", not "loud"\. Write tone="default"\.$/],
    [`<Tag text="New">a</Tag>`, /text belongs inside <Text>…<\/Text>\. <Tag> holds components/],
    [`<DiscordLink channel={config.c} />`, /^a DiscordLink needs a label or a name\. Write label="Open the message", or name=\{row\.channel_name\} for a #mention\.$/],
    [`<DiscordLink channel={config.c} label="Open" name="general" />`, /^a DiscordLink has a label or a name, not both\. Keep name for a #mention or @mention, or label for a plain link\. For example, write <DiscordLink/],
    [`<DiscordLink channel={config.c} user={config.u} label="Open" />`, /^a DiscordLink goes to a channel or to a user, not both\. Write two DiscordLinks\. For example, write <DiscordLink/],
    [`<DiscordLink message={config.m} label="Open" />`, /^a DiscordLink's message needs its channel\. Add channel=\{row\.channel_id\}\.$/],
    [`<DiscordLink label="Open" />`, /^a DiscordLink needs channel=\{…\} \(and message=\{…\} for one message\) or user=\{…\}\.$/],
    [`<DiscordLink channel={config.c} label={config.words} />`, /^a DiscordLink's label is fixed words, in quotes\. Write label="Open the message"\. For a name from data or the row, write name=\{row\.channel_name\}\.$/],
    [`<DiscordLink channel={config.c} name={5} />`, /^name is text, in quotes, not 5\. Write it in quotes, like "Name"\.$/],
    [`<Text quote format="relative">a</Text>`, /^quote is for someone's words\. It takes no format\. Take format out\. Write <Text quote>/],
    [`<Text quote={true}>a</Text>`, /^quote takes no value\. Write <Text quote>\.$/],
    [`<Text quote="yes">a</Text>`, /^quote takes no value\. Write <Text quote>\.$/],
  ];
  for (const [body, expected] of cases) assert.match(problem(page(body)).message, expected, body);
  // A Person's time is a date from data, config or the row; the row is the usual one.
  assert.deepEqual(childrenOf(compiled(page(`<Person name="Ada" time={bot.data("a").at} />`)).tree.root)[0]!.p!.time, { data: 0, path: ["at"] });
  assert.deepEqual(childrenOf(compiled(page(`<Person name="Ada" time={config.since} />`)).tree.root)[0]!.p!.time, { config: "since" });
});

test("a page holds ids, never a web address: href, url, to and link are refused on any part", () => {
  const message = "a page can't hold a web address. Use <DiscordLink> with ids. <DiscordLink channel={row.channel_id} message={row.message_id} label=\"Open the message\" />.";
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
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "avatar", tag: "tone" }]`), "A column draws one of avatar, tag, channel or progress. Make a second column. Write { key: \"points\", label: \"Progress\", progress: \"goal\" }.");
  assert.equal(refused(`[{ key: "name", label: "Member", tag: "tone", channel: "channel_id" }]`), "A column draws one of avatar, tag, channel or progress. Make a second column. Write { key: \"points\", label: \"Progress\", progress: \"goal\" }.");
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "avatar", format: "user" }]`), "a column with avatar, tag, channel or progress has no format. Take format out. Write { key: \"points\", label: \"Progress\", progress: \"goal\" }.");
  assert.equal(refused(`[{ key: "where", label: "Where", message: "message_id" }]`), "a column's message needs its channel. Write { key: \"name\", label: \"Message\", channel: \"channel_id\", message: \"message_id\" }.");
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: true }]`), "a column's avatar is a field's name, in quotes, like \"avatar\", not true.");
  assert.equal(refused(`[{ key: "status", label: "Status", tag: "" }]`), "a column's tag is a field's name, in quotes, like \"tone\", not \"\".");
  assert.equal(refused(`[{ key: "name", label: "Member", href: "url" }]`), "a column is { key, label, format?, align?, avatar?, tag?, channel?, message?, progress?, unit? }, not \"href\". Write columns={[{ key: \"points\", label: \"Points\" }]}.");
  assert.equal(refused(`["name"]`), "each column is { key, label, format?, align?, avatar?, tag?, channel?, message?, progress?, unit? }. Write columns={[{ key: \"points\", label: \"Points\" }]}.");
  // The new keys name fields of the row, so a declared output checks them as it checks `key`.
  const context: PageContext = { data: { cases: { output: { type: "array", items: { type: "object", properties: { name: {}, avatar: {}, status: {}, tone: {} } } } } } };
  const good = table(`[{ key: "name", label: "Member", avatar: "avatar" }, { key: "status", label: "Status", tag: "tone", align: "end" }]`, context);
  assert.equal(good.ok && good.tree.kit, 2);
  assert.equal(refused(`[{ key: "name", label: "Member", avatar: "picture" }]`, context),
    "\"picture\" isn't a field of bot.data(\"cases\") (fields name, avatar, status, tone). Add it to the data's output or use one of those. For example, return a name field and show <Text>{bot.data(\"people\")[0].name}</Text>.");
  // Columns that use none of the new keys are the tree they were.
  const old = table(`[{ key: "name", label: "Member" }, { key: "status", label: "Status", format: "number", align: "end" }]`, context);
  assert.equal(old.ok && "kit" in old.tree, false);
});

const TITLE_PLACE = "title is for a Text inside a Button, or first in a Window. It is the window's title. For a heading on the page, write <Section title=\"…\">.";
/** A Button with something inside it: `confirm` is there unless a case is about leaving it out. */
const button = (inside: string, props = `confirm="Save these changes?"`) => page(`<Button action={bot.method("m")} label="Go" ${props}>${inside}</Button>`);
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
  const plain = compiled(page(`<Button action={bot.method("m")} label="Go" confirm="Save these changes?" />`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(childrenOf(plain.root)[0]), `{"t":"Button","p":{"action":{"lit":"m"},"label":{"lit":"Go"},"confirm":{"lit":"Save these changes?"}}}`);
});

test("a Button's window: what it may hold, and what to write when it may not", () => {
  const needsConfirm = `a Button with parts inside needs confirm. Add confirm="…", one sentence that says what happens.`;
  const cases: Array<[string, string]> = [
    [button(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]} />`), "a Button's window holds Field, Person and Text. Put <Table> on the page or in a Window. For example, put a <Text>Note</Text> in the Button."],
    [button(`<Section><Text>a</Text></Section>`), "a Button's window holds Field, Person and Text. Put <Section> on the page or in a Window. For example, put a <Text>Note</Text> in the Button."],
    [button(`<Button action={bot.method("m")} label="Again" />`), "a Button's window holds Field, Person and Text. Put <Button> on the page or in a Window. For example, put a <Text>Note</Text> in the Button."],
    [button(`<Tag text="New" />`), "a Button's window holds Field, Person and Text. Put <Tag> on the page or in a Window. For example, put a <Text>Note</Text> in the Button."],
    [page(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]}>{(row) => (
      <Button action={bot.method("m")} label="Go" confirm="Save these changes?"><List of={bot.data("more")}>{(item) => <Text>{item.a}</Text>}</List></Button>)}</Table>`),
      "a Button's window holds Field, Person and Text. Put <List> on the page or in a Window. For example, put a <Text>Note</Text> in the Button."],
    [button(textField("a"), ``), needsConfirm],
    [button(textField("a"), `confirm=""`), needsConfirm],
    [button(`<Text title>Sure?</Text>`, `tone="danger"`), needsConfirm],
    [button(["a", "b", "c", "d", "e", "f", "g", "h", "i"].map(name => textField(name)).join("")), "a Button's window has 8 fields at most, not 9. Ask for less, or use a Form on the page. For example, use <Form action={bot.method(\"save\")}> for the fields."],
    [button(`<Text>a</Text>`.repeat(13)), "a Button's window holds 12 parts at most, not 13. Put the rest on the page or in a Window. For example, move <Text>Details</Text> to a Section on the page."],
    [button(textField("id"), `confirm="Save these changes?" args={{ id: config.a }}`),
      `the field "id" has the name of one of the Button's args, and args win. The field would never be sent. Give the field another name. For example, write name="reason" on the Field.`],
    [button(textField("a") + textField("a")), "two fields in one window are named \"a\". Give each its own name. For example, use name=\"reason\" and name=\"note\"."],
    [button(`<Text title>One</Text><Text title>Two</Text>`), "a Button's window has one title. Make the second a plain <Text>."],
    [button(`<Text title tone="danger">Ban?</Text>`), "a title Text takes no tone. The window styles its title. Take tone out. Write <Text title>Details</Text>."],
    [button(`<Text title size="lg">Ban?</Text>`), "a title Text takes no size. The window styles its title. Take size out. Write <Text title>Details</Text>."],
    [button(`<Text title format="relative">{config.at}</Text>`), "a title Text takes no format. The window styles its title. Take format out. Write <Text title>Details</Text>."],
    [button(`<Text quote title>Ban?</Text>`), "a title Text takes no quote. The window styles its title. Take quote out. Write <Text title>Details</Text>."],
    [button(`<Text title />`), "a title Text needs its words. <Text title>Ban {row.name}?</Text>."],
    [button(`<Text title={true}>Ban?</Text>`), "title takes no value. Write <Text title>."],
    [button(`Ban them?`), "text belongs inside <Text>…</Text>. <Button> holds components."],
    [button(`{config.line}`), "a value belongs inside <Text>…</Text>. <Button> holds components."],
    // The title is a window's: on the page a heading is a Section's.
    [page(`<Text title>Members</Text>`), TITLE_PLACE],
    [page(`<Section><Text title>Members</Text></Section>`), TITLE_PLACE],
    [page(`<List of={bot.data("rows")}>{(row) => <Text title>{row.name}</Text>}</List>`), TITLE_PLACE],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
  // The old five-field, eight-part window still compiles.
  compiled(button(["a", "b", "c", "d", "e"].map(name => textField(name)).join("") + `<Text title>T</Text><Text>a</Text><Person name="Ada" />`));
  // A field may be named like another Button's arg, or like a field in another Button's window.
  compiled(page(`<Button action={bot.method("m")} label="One" confirm="Save these changes?" args={{ id: config.a }}>${textField("why")}</Button>
    <Button action={bot.method("m")} label="Two" confirm="Save these changes?" args={{ why: config.a }}>${textField("id")}${textField("note")}</Button>`));
});

test("max on a text Field is the most characters: a whole number from 1 to 4,000", () => {
  const form = (field: string) => page(`<Form action={bot.method("m")}>${field}</Form>`);
  for (const max of [0, 4001, 1.5, -3]) {
    const expected = `max on a text Field is the most characters. A whole number from 1 to 4,000, not ${max}. Write max={500}.`;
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

test("when on a Field reads the row or config and never goes on a must", () => {
  const inList = (field: string) => page(`<List of={bot.data("rows")}>{(row) => (
    <Button action={bot.method("m")} label="Go" confirm="Save these changes?">${field}</Button>)}</List>`);
  const tree = compiled(inList(`<Field name="strike" label="Give a strike" type="boolean" default={true} when={row.gives_strike} />
    <Field name="note" label="Note" type="text" when={config.keepNotes} required={false} />`)).tree;
  onlyKnownShapes(tree);
  const fields = childrenOf(childrenOf(tree.root)[0]!.row!);
  assert.equal(JSON.stringify(fields[0]),
    `{"t":"Field","p":{"name":{"lit":"strike"},"label":{"lit":"Give a strike"},"type":{"lit":"boolean"},"default":{"lit":true},"when":{"row":["gives_strike"]}}}`);
  assert.deepEqual(fields[1]!.p!.when, { config: "keepNotes" });
  const cases: Array<[string, string]> = [
    [inList(`<Field name="a" label="A" type="text" when={bot.data("rules").strikes} />`),
      "a Field's when reads the row or config, not bot.data. The window must know it the moment it opens. Return the yes or no in the row, like when={row.gives_strike}."],
    [inList(`<Field name="a" label="A" type="text" when={row.on} required />`), "a Field that can be hidden can't be required. Check it in the method. Leave required out. For example, write <Field name=\"note\" label=\"Note\" type=\"text\" when={row.needs_note} />."],
    [inList(`<Field name="a" label="A" type="text" required={true} when={row.on} />`), "a Field that can be hidden can't be required. Check it in the method. Leave required out. For example, write <Field name=\"note\" label=\"Note\" type=\"text\" when={row.needs_note} />."],
    [inList(`<Field name="a" label="A" type="text" when="yes" />`), "when needs a value from data, config or the row. Write when={bot.data(\"name\").field} or when={row.field}. To always show the part, leave when out."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
});

test("a red Button with no confirm compiles, with a warning that says what to add", () => {
  const warned = compiled(page(`<Button action={bot.method("m")} label="Wipe" tone="danger" />`));
  assert.deepEqual(warned.warnings.map(warning => warning.message), [`A red button asks first. Add confirm="…", one sentence that says what happens.`]);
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
    <Section title="Safety"><Section tone={"danger"}><Button action={bot.method("m")} label="End" confirm="Save these changes?"><Text title>End it?</Text></Button></Section></Section>`)).tree;
  assert.equal(JSON.stringify(childrenOf(childrenOf(childrenOf(placed.root)[0]!)[0]!)[0]!.p),
    `{"tone":{"lit":"warning"},"title":{"lit":"Slow mode is on"},"description":{"config":"slow_line"}}`);
  assert.deepEqual(childrenOf(childrenOf(placed.root)[1]!)[0]!.p, { tone: { lit: "danger" } });
  // A Section without a tone is the bytes it was.
  const plain = compiled(page(`<Section title="Possible raid"><Text>a</Text></Section>`)).tree;
  assert.equal("kit" in plain, false);
  assert.equal(JSON.stringify(childrenOf(plain.root)[0]), `{"t":"Section","p":{"title":{"lit":"Possible raid"}},"c":[{"t":"Text","p":{},"c":[{"lit":"a"}]}]}`);

  const tone = `A Section's tone is "danger" or "warning". Write <Section tone="warning"><Text>Check this.</Text></Section>.`;
  const holds = (part: string) => `A Section with a tone holds Text, DiscordLink and Button. Put <${part}> after the Section. For example, write <Section tone="warning"><Text>Check this.</Text></Section>.`;
  const cases: Array<[string, string]> = [
    [page(`<Section tone="info"><Text>a</Text></Section>`), tone],
    [page(`<Section tone="success"><Text>a</Text></Section>`), tone],
    [page(`<Section tone={config.tone}><Text>a</Text></Section>`), tone],
    [page(`<Section tone={bot.data("overview").tone}><Text>a</Text></Section>`), tone],
    [page(`<Section tone><Text>a</Text></Section>`), tone],
    [page(`<Section tone="danger" columns={2}><Text>a</Text></Section>`), "A Section with a tone has no columns. Take columns out. Write <Section tone=\"warning\"><Text>Check this.</Text></Section>."],
    [page(`<Section columns={1} tone="warning"><Text>a</Text></Section>`), "A Section with a tone has no columns. Take columns out. Write <Section tone=\"warning\"><Text>Check this.</Text></Section>."],
    [page(`<Section tone="warning"><Text>a</Text><Stat label="A" value={config.a} /></Section>`), holds("Stat")],
    [page(`<Section tone="warning"><Section><Text>a</Text></Section></Section>`), holds("Section")],
    [page(`<Section tone="danger"><Tag text="New" /></Section>`), holds("Tag")],
    [page(`<Section tone="danger"><Person name="Ada" /></Section>`), holds("Person")],
    [page(`<Section tone="danger"><Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]} /></Section>`), holds("Table")],
    // A fact is a Section, so it has no place in the box either.
    [page(`<Section tone="danger"><Section title="Joined" fact><Text>a</Text></Section></Section>`), holds("Section")],
    [page(`<List of={bot.data("rows")}>{(row) => <Section tone="danger"><Text>{row.a}</Text></Section>}</List>`),
      "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text. Write <Text tone=\"warning\">Check this.</Text>."],
    [page(`<Table of={bot.data("rows")} columns={[{ key: "a", label: "A" }]}>{(row) => <Section tone="warning"><Text>{row.a}</Text></Section>}</Table>`),
      "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text. Write <Text tone=\"warning\">Check this.</Text>."],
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
  const noTitle = `A fact needs a title. It is the label. <Section title="Joined" fact>.`;
  const onePart = "A fact holds one part. For more, use a Section without fact. Write <Section title=\"Details\"><Text>First</Text><Text>Second</Text></Section>.";
  const kinds = "A fact holds a Text, Tag, DiscordLink or Person. A Button goes after the fact, not in it. Write <Section title=\"Status\" fact><Tag text=\"Ready\" /></Section>.";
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
    [page(`<Section title="Joined" fact columns={2}><Text>a</Text></Section>`), "A fact has no columns. Put the facts in a Section with columns. Write <Section columns={2}> around the facts."],
    [page(`<Section title="Joined" columns={1} fact><Text>a</Text></Section>`), "A fact has no columns. Put the facts in a Section with columns. Write <Section columns={2}> around the facts."],
    [page(`<Section title="Joined" fact tone="danger"><Text>a</Text></Section>`), "A fact has no tone. Put the tone on the Text inside. Write <Text tone=\"warning\">Check this.</Text> inside the fact."],
    [page(`<Section title="Joined" tone="warning" fact><Text>a</Text></Section>`), "A fact has no tone. Put the tone on the Text inside. Write <Text tone=\"warning\">Check this.</Text> inside the fact."],
    [page(`<Section title="Joined" description="When they came" fact><Text>a</Text></Section>`), "A fact is a title and one part. Leave description out. Write <Section title=\"Joined\" fact><Text>Today</Text></Section>."],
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
  const filtersList = `filters is a list like [{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }].`;
  const filtersFixed = `${filtersList} Write it out on the page. It can't come from data, config or the row.`;
  const searchWords = `search is fixed words, in quotes. Write search="Search by name". They are the box's grey hint.`;
  const searchEmpty = `search needs its words. They are the box's grey hint, like search="Search by name". For no search box, leave search out.`;
  const plainName = (written: string) => `a filter's name is a plain name, like "kind". Use letters, digits and _ (up to 32, starting with a letter), not ${written}.`;
  const notRows = (part: string) => `a paged ${part} reads .rows. Return { rows, total } from the data handler, and end of with .rows, like of={bot.data("cases").rows}.`;
  const sentName = (name: string) => `a filter can't be named "${name}". The page sends q, page and limit itself. Give it another name, like "kind".`;
  const kept = (part: string, sent: string) => `q, page and limit are names the page keeps for a ${part} with paged, search or filters. Take ${sent} out of bot.data's args, or give it another name. For example, write bot.data("rows", { view: "all" }).`;
  const elsewhere = (prop: string, part: string) => `${prop} is for a Table or a List. <${part}> takes no ${prop}. Put it on the Table or List that shows the rows. For example, write <List of={bot.data("rows")} search="Search">{(row) => <Text>{row.name}</Text>}</List>.`;
  const tooFew = (count: number) => `a filter has 2 to 25 choices. "kind" has ${count}. Write at least two, like [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }], or take the filter out.`;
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
    [table(`filters={[${filter("kind")}, ${filter("kind")}]}`), `two filters are named "kind". Give each its own name. For example, name one "kind" and the other "status".`],
    [table(`filters={[${filter("my kind")}]}`), plainName(`"my kind"`)],
    [table(`filters={[${filter("1st")}]}`), plainName(`"1st"`)],
    [table(`filters={[${filter("_kind")}]}`), plainName(`"_kind"`)],
    [table(`filters={[${filter("")}]}`), plainName(`""`)],
    [table(`filters={[${filter("a".repeat(33))}]}`), plainName(`"${"a".repeat(33)}"`)],
    [table(`filters={[{ name: 5, label: "Kind", choices: ${two} }]}`), plainName("5")],
    [table(`filters={[{ label: "Kind", choices: ${two} }]}`), `each filter needs a name, like { name: "kind" }. The data handler gets the pick under it.`],
    [table(`filters={[${filter("constructor")}]}`), `a filter can't be named "constructor". Give it another name, like "kind".`],
    [table(`filters={[${filter("view")}]}`, `bot.data("cases", { view: "all" }).rows`),
      `the filter "view" is also written in bot.data's args, and the filter's pick is what the page sends. Take view out of the args, or give the filter another name. For example, keep the choice in filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}.`],
    [list(`filters={[${filter("kind")}, ${filter("view")}]}`, `bot.data("cases", { view: config.view })`),
      `the filter "view" is also written in bot.data's args, and the filter's pick is what the page sends. Take view out of the args, or give the filter another name. For example, keep the choice in filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}.`],
    // One to four filters, each with 2 to 25 choices, written out on the page.
    [table(`filters={[${["a", "b", "c", "d", "e"].map(name => filter(name)).join(", ")}]}`), "a list has 4 filters at most, not 5. Take one out, or make two of them one filter. For example, keep a filter named \"kind\"."],
    [table(`filters={[]}`), filtersList],
    [table(`filters`), filtersList],
    [table(`filters="kind"`), filtersList],
    [table(`filters={["kind"]}`), "each filter is { name, label, choices }. Write { name: \"kind\", label: \"Kind\", choices: [{ label: \"All\", value: \"all\" }, { label: \"Mine\", value: \"mine\" }] }."],
    [table(`filters={bot.data("kinds")}`), filtersFixed],
    [table(`filters={config.filters}`), filtersFixed],
    [table(`filters={[${filter("kind", `[{ label: "All", value: "all" }]`)}]}`), tooFew(1)],
    [table(`filters={[${filter("kind", "[]")}]}`), tooFew(0)],
    [table(`filters={[${filter("kind", many(26))}]}`), `a filter has 2 to 25 choices. "kind" has 26. Keep the main ones, and let search find the rest. For example, keep "all" and "mine".`],
    [table(`filters={[{ name: "kind", label: "Kind" }]}`), `a filter's choices is a list like [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }].`],
    [table(`filters={[${filter("kind", `[{ label: "All", value: "all", tone: "muted" }, { label: "Mine", value: "mine" }]`)}]}`), `a choice is { label, value }, not "tone". Write { label: "First", value: "first" }.`],
    [table(`filters={[${filter("kind", `[{ label: "All", value: true }, { label: "Mine", value: "mine" }]`)}]}`), "a choice's value is text or a number. Write { label: \"First\", value: \"first\" }."],
    [table(`filters={[{ name: "kind", label: "Kind", choices: ${two}, value: "all" }]}`), `a filter is { name, label, choices }, not "value". Write { name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }.`],
    [table(`filters={[{ name: "kind", choices: ${two} }]}`), `a filter's label is text, in quotes, like "Kind".`],
    [table(`filters={[{ name: "kind", label: "", choices: ${two} }]}`), `a filter's label is text, in quotes, like "Kind".`],
    // search is the box's grey hint: fixed words, 1 to 60 characters.
    [table(`search="${"a".repeat(61)}"`), `search is the box's grey hint, 1 to 60 characters. This is 61. Write a short one, like search="Search by name".`],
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

test("a list's controls warn about missing input names and output shapes, and refuse invalid first args", () => {
  const rows = { type: "array", items: { type: "object", properties: { name: { type: "string" } } } };
  const output = { type: "object", properties: { rows, total: { type: "integer" } } };
  const input = (...names: string[]) => ({ type: "object", properties: Object.fromEntries(names.map(name => [name, { type: ["page", "limit"].includes(name) ? "integer" : "string" }])) });
  const all = input("view", "q", "what", "page", "limit");
  const source = page(`<Table of={bot.data("cases", { view: "all" }).rows} paged search="Search"
  filters={[{ name: "what", label: "What", choices: [{ label: "All", value: "all" }, { label: "Bans", value: "ban" }] }]}
  columns={[{ key: "name", label: "Name" }]} />`);
  const warnings = (context: PageContext, from = source) => compiled(from, context).warnings.map(warning => warning.message);
  // The runtime refuses an arg the input doesn't list, so the names the page sends are named, in the order it sends them.
  const rejected = compilePage("ui/index.tsx", source, { data: { cases: { input: input("view"), output } } });
  assert.equal(rejected.ok, false);
  const unlisted = rejected.warnings;
  assert.deepEqual(unlisted.map(warning => warning.message),
    [`bot.data("cases")'s input doesn't list q, what, page, limit, which this Table sends. The call would be refused. Add them to the input's properties in ui.data, and leave them out of required. For example, add { q: { type: "string" } } to properties.`]);
  assert.deepEqual([unlisted[0]!.path, unlisted[0]!.line], ["ui/index.tsx", 5]);
  assert.deepEqual(warnings({ data: { cases: { input: input("view", "what", "page", "limit"), output } } }),
    [`bot.data("cases")'s input doesn't list q, which this Table sends. The call would be refused. Add it to the input's properties in ui.data, and leave it out of required. For example, add { q: { type: "string" } } to properties.`]);
  assert.equal(compilePage("ui/index.tsx", source, { data: { cases: { input: { type: "object" }, output } } }).warnings.length, 1);
  // All listed, rows a list and total a number (or left out): nothing to say.
  assert.deepEqual(warnings({ data: { cases: { input: all, output } } }), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows, total: { type: "number" } } } } } }), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows } } } } }), []);
  assert.match(problem(source, { data: { cases: { output } } }).message, /sends view.*Add view \(text\)/);
  assert.deepEqual(warnings({}), []);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows: { type: "object", properties: {} }, total: { type: "integer" } } } } } }),
    ["a paged Table reads rows as a list. Make rows { type: \"array\", items: {…} } in bot.data(\"cases\")'s output."]);
  assert.deepEqual(warnings({ data: { cases: { input: all, output: { type: "object", properties: { rows, total: { type: "string" } } } } } }),
    ["total is how many rows there are in all, a number. Make total { type: \"integer\" } in bot.data(\"cases\")'s output."]);
  // A list that is not paged sends what was typed and the filters' picks, and no page or limit.
  const notes = page(`<List of={bot.data("notes")} search="Search notes" filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}>{(row) => <Text>{row.text}</Text>}</List>`);
  assert.deepEqual(compilePage("ui/index.tsx", notes, { data: { notes: { input: input(), output: { type: "array", items: { type: "object", properties: { text: {} } } } } } }).warnings.map(warning => warning.message),
    [`bot.data("notes")'s input doesn't list q, kind, which this List sends. The call would be refused. Add them to the input's properties in ui.data, and leave them out of required. For example, add { q: { type: "string" } } to properties.`]);
});

/** Every part of a tree: the page's, each row's and each Window's. */
const partsOf = (node: PageNode): PageNode[] =>
  [node, ...(node.c ?? []).flatMap(child => "t" in child ? partsOf(child) : []), ...(node.row ? partsOf(node.row) : [])];

/** The fetches the parts read. With `outsideWindows`, only by parts a tab from before kit 2 draws: it draws no Window. */
function fetchesReadBy(node: PageNode, outsideWindows: boolean, into = new Set<number>()): Set<number> {
  if (outsideWindows && node.t === "Window") return into;
  const see = (value: PageValue) => {
    if ("data" in value) into.add(value.data);
  };
  for (const prop of Object.values(node.p ?? {})) {
    if ("args" in prop) Object.values(prop.args).forEach(see);
    else see(prop);
  }
  for (const child of node.c ?? []) {
    if ("t" in child) fetchesReadBy(child, outsideWindows, into);
    else see(child);
  }
  if (node.row) fetchesReadBy(node.row, outsideWindows, into);
  return into;
}
/** The fetches that take the row that was pressed. */
const rowFetches = (tree: PageTree) => tree.data.flatMap((fetch, index) => Object.values(fetch.args).some(value => "row" in value) ? [index] : []);

/** Rule 1.2 for a Window: its own props are fixed words, and no part outside a Window reads a fetch that takes a row. */
function windowsAreSafeInAnOldTab(tree: PageTree, name: string): void {
  for (const part of partsOf(tree.root)) {
    if (part.t !== "Window") continue;
    for (const [prop, value] of Object.entries(part.p ?? {})) assert.equal("lit" in value, true, `${name}: a Window's ${prop}`);
  }
  const outside = fetchesReadBy(tree.root, true);
  assert.deepEqual(rowFetches(tree).filter(index => outside.has(index)), [], name);
}

/** A list whose rows open a Window, and the Window with these parts in its Section. */
const PEOPLE = `<List of={bot.data("people")} opens="member">{(row) => <Text>{row.name}</Text>}</List>`;
const windowed = (inside: string, opener = PEOPLE, props = `id="member" title="Member"`) =>
  page(`${opener}\n<Window ${props}>{(row) => (<Section>${inside}</Section>)}</Window>`);
const PERSON = `bot.data("person", { user: row.user_id })`;

test("a Window is one row's record: a list's rows open it, and its fetches take the row that was pressed", () => {
  for (const [name, taking] of [["window", 2], ["window-title", 1]] as const) {
    const result = kit2(name);
    sameBytes(name);
    onlyKnownShapes(result.tree);
    assert.equal(result.tree.v, 1, name);
    assert.equal(result.tree.kit, 2, name);
    assert.deepEqual(result.warnings, [], name);
    assert.equal(rowFetches(result.tree).length, taking, name);
    windowsAreSafeInAnOldTab(result.tree, name);
  }
  // The Window is the Page's child, with its content where a List's template lives. The list holds the Window's id.
  const tree = compiled(windowed(`<Stat label="Strikes" value={${PERSON}.strikes} /><Text>{${PERSON}.note}</Text>`)).tree;
  assert.equal(tree.v, 1);
  assert.equal(tree.kit, 2);
  onlyKnownShapes(tree);
  const [list, window] = childrenOf(tree.root);
  assert.deepEqual(list!.p!.opens, { lit: "member" });
  assert.equal(JSON.stringify(window),
    `{"t":"Window","p":{"id":{"lit":"member"},"title":{"lit":"Member"}},"row":{"t":"Section","p":{},"c":[{"t":"Stat","p":{"label":{"lit":"Strikes"},"value":{"data":1,"path":["strikes"]}}},{"t":"Text","p":{},"c":[{"data":1,"path":["note"]}]}]}}`);
  // Written twice in one Window it is one fetch, and its arg is the row's field.
  assert.deepEqual(tree.data, [{ name: "people", args: {} }, { name: "person", args: { user: { row: ["user_id"] } } }]);
  // The same words in another Window are that Window's own fetch: each one belongs to one Window.
  const two = compiled(page(`${PEOPLE}
<List of={bot.data("flagged")} opens="other">{(row) => <Text>{row.name}</Text>}</List>
<Window id="member" title="Member">{(row) => <Stat label="Strikes" value={${PERSON}.strikes} />}</Window>
<Window id="other" title="Other">{(row) => <Stat label="Strikes" value={${PERSON}.strikes} />}</Window>`));
  assert.deepEqual(two.tree.data.map(fetch => fetch.name), ["people", "flagged", "person", "person"]);
  assert.deepEqual(two.warnings, []);
  // A record has lists of its own: a List or a Table in a Window, each row its own.
  const record = compiled(windowed(`<List of={bot.data("cases", { member: row.user_id }).rows} paged limit={10}>{(row) => (
  <Section><Text>{row.what}</Text><Button action={bot.method("undo")} args={{ id: row.id }} label="Undo" /></Section>)}</List>
<Table of={bot.data("notes", { member: row.user_id })} columns={[{ key: "text", label: "Note" }]} />`)).tree;
  assert.deepEqual(record.data.slice(1), [
    { name: "cases", args: { member: { row: ["user_id"] }, page: { lit: 1 }, limit: { lit: 10 } } },
    { name: "notes", args: { member: { row: ["user_id"] } } },
  ]);
  windowsAreSafeInAnOldTab(record, "a record's lists");
});

test("a member data fetch that takes a Window's row warns once per data name per page", () => {
  const context = (access: "member" | "guildAdmin" | "owner" | undefined): PageContext => ({
    data: {
      people: { output: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" } } } } },
      ticket: { access, input: { type: "object", properties: { id: { type: "string" } } }, output: { type: "string" } },
      profile: { access, input: { type: "object", properties: { id: { type: "string" } } }, output: { type: "string" } },
    },
  });
  const message = (name: string) => `bot.data("${name}") is for members and takes the row's id, so any member can send any id here. Return only what every member may see about any row, or make the data guildAdmin. For example, declare { access: "guildAdmin" } on that data.`;
  const inside = `<Text>{row.name}</Text>\n<Text>{bot.data("ticket", { id: row.id })}</Text>`;
  const source = windowed(inside);
  assert.deepEqual(compiled(source, context("member")).warnings, [
    { path: "ui/index.tsx", line: 7, column: 8, code: "member_row_data", part: "Text", message: message("ticket") },
  ]);
  for (const access of ["guildAdmin", "owner", undefined] as const) {
    assert.deepEqual(compiled(source, context(access)).warnings, [], access);
  }
  for (const fetch of [`bot.data("ticket")`, `bot.data("ticket", { id: "fixed" })`, `bot.data("ticket", { id: config.ticket })`]) {
    assert.deepEqual(compiled(windowed(`<Text>{row.name}</Text><Text>{${fetch}}</Text>`), context("member")).warnings, [], fetch);
  }
  // Repeated calls, different row args and another Window still warn only once for that data name.
  const repeated = page(`${PEOPLE}
${PEOPLE.replace('opens="member"', 'opens="other"')}
<Window id="member" title="Member">{(row) => <Section>${inside}
<Text>{bot.data("ticket", { id: row.id })}</Text>
<Text>{bot.data("ticket", { id: row.name })}</Text>
<Text>{bot.data("profile", { id: row.id })}</Text></Section>}</Window>
<Window id="other" title="Other">{(row) => <Section>${inside}</Section>}</Window>`);
  for (const path of ["ui/index.tsx", "ui/other.tsx"]) {
    assert.deepEqual(compiled(repeated, context("member"), path).warnings.map(warning => warning.message),
      [message("ticket"), message("profile")]);
  }
});

test("the moderation page compiles as the design wrote it: 159 parts, 8 fetches, nothing an old tab can't read", () => {
  const source = fixtureText("kit2/moderation.tsx.txt");
  assert.equal(Buffer.byteLength(source), 19144);
  assert.equal(source.split("\n").length - 1, 291);
  const result = kit2("moderation");
  sameBytes("moderation");
  onlyKnownShapes(result.tree);
  windowsAreSafeInAnOldTab(result.tree, "moderation");
  assert.equal(result.tree.v, 1);
  assert.equal(result.tree.kit, 2);
  assert.equal(result.tree.order, 10);
  assert.deepEqual(result.warnings, []);
  const parts = partsOf(result.tree.root);
  assert.equal(parts.length, 159);
  const kinds: Record<string, number> = {};
  for (const part of parts) kinds[part.t] = (kinds[part.t] ?? 0) + 1;
  assert.deepEqual(kinds, {
    Text: 69, Button: 24, Section: 23, Field: 13, Stat: 6, Person: 5, Tab: 4, List: 4, Tag: 3, DiscordLink: 3, Window: 2, Page: 1, Tabs: 1, Table: 1,
  });
  assert.equal(parts.filter(part => part.t === "Section" && part.p?.fact).length, 8);
  assert.equal(result.tree.data.length, 8);
  assert.deepEqual(result.tree.data.map(fetch => fetch.name), [
    "moderation_overview", "moderation_cases", "moderation_people", "moderation_cases", "moderation_cases",
    "moderation_person", "moderation_cases", "moderation_case",
  ]);
  assert.deepEqual(rowFetches(result.tree), [5, 6, 7]);
  // Two Windows, the Page's own children. The case window's first part is its title Text.
  const windows = childrenOf(result.tree.root).filter(part => part.t === "Window");
  assert.deepEqual(windows.map(window => window.p?.id), [{ lit: "member" }, { lit: "case" }]);
  assert.equal(JSON.stringify(childrenOf(windows[1]!.row!)[0]), `{"t":"Text","p":{"title":{"lit":true}},"c":[{"row":["headline"]}]}`);
  assert.equal(parts.filter(part => part.p?.opens).length, 4);
});

test("bot.data's args take a Window's own row, and no other row", () => {
  const outside = page(`<List of={bot.data("rows")}>{(row) => <Stat label="a" value={bot.data("week", { id: row.id }).total} />}</List>`);
  assert.equal(problem(outside).message,
    `bot.data's args can't use the row. A page fetches its data once when it loads, so fetch everything one handler needs, and put the row's fields inside the List's or Table's template. For more about one row, open a Window from the list (opens="id"). Inside a Window, bot.data's args can use the Window's row.`);
  // A list inside a Window has its own row, and a fetch can't take that one.
  const cases = `bot.data("cases", { member: row.user_id })`;
  const inner = windowed(`<List of={${cases}}>{(row) => <Stat label="a" value={bot.data("case", { id: row.id }).total} />}</List>`);
  assert.equal(problem(inner).message,
    "bot.data's args can't use this row. Inside a Window only the Window's own row can go in bot.data's args, and this is a List's or Table's row. Return what each row needs in the list's rows. For example, return a name field and show <Text>{row.name}</Text>.");
  const table = windowed(`<Table of={${cases}} columns={[{ key: "what", label: "What" }]}>{(row) => <Stat label="a" value={bot.data("case", { id: row.id }).total} />}</Table>`);
  assert.match(problem(table).message, /bot\.data's args can't use this row/);
  // And from in there the Window's row is out of reach, under another name too: a row's value says no "which row".
  const reach = "row is the Window's row, and inside a List's or Table's template a page can read only that list's own row. Return what each row needs in the list's rows. For example, return a name field and show <Text>{row.name}</Text>.";
  assert.equal(problem(windowed(`<List of={${cases}}>{(item) => <Text>{row.name}</Text>}</List>`)).message, reach);
  assert.equal(problem(windowed(`<List of={${cases}}>{(item) => <Text>{row}</Text>}</List>`)).message, reach);
  assert.equal(problem(windowed(`<List of={${cases}}>{(item) => <Stat label="a" value={bot.data("case", { id: row.user_id }).total} />}</List>`)).message, reach);
  assert.equal(problem(windowed(`<List of={${cases}}>{(item) => <Button action={bot.method("m")} args={{ user: row.user_id }} label="Go" />}</List>`)).message, reach);
  // A fetch's arg still can't come from another fetch, in a Window too.
  assert.match(problem(windowed(`<Stat label="a" value={bot.data("case", { id: ${PERSON}.last }).total} />`)).message, /bot\.data's args can't come from another data result/);
});

test("opens names a Window on the page, on a Table or a List", () => {
  const cases: Array<[string, string]> = [
    [page(PEOPLE), `opens="member" names no Window: this page has none. Write <Window id="member" title="…">{(row) => <Section>…</Section>}</Window> inside the Page, or take opens out.`],
    [windowed(`<Text>{row.name}</Text>`, PEOPLE, `id="person" title="Person"`),
      `opens="member" names no Window on this page (have person). Use one of those, or write <Window id="member" title="…">{(row) => <Section>…</Section>}</Window> inside the Page.`],
    [page(`<Table of={bot.data("people")} opens="member" columns={[{ key: "name", label: "Name" }]} />`),
      `opens="member" names no Window: this page has none. Write <Window id="member" title="…">{(row) => <Section>…</Section>}</Window> inside the Page, or take opens out.`],
    [page(`<Section opens="member"><Text>a</Text></Section>`), "opens is for a Table or a List. <Section> takes no opens. Put it on the Table or List whose rows open the Window. For example, write opens=\"member\" on the list."],
    [page(`<Button action={bot.method("m")} label="Go" opens="member" />`), "opens is for a Table or a List. <Button> takes no opens. Put it on the Table or List whose rows open the Window. For example, write opens=\"member\" on the list."],
    [page(`<List of={bot.data("people")} opens={config.window}>{(row) => <Text>{row.name}</Text>}</List>`),
      `opens is a Window's id, in quotes. Write opens="member". It can't come from data, config or the row. Every row of the list opens the same Window.`],
    [page(`<List of={bot.data("people")} opens="2nd one">{(row) => <Text>{row.name}</Text>}</List>`), "opens is a Window's id, in quotes, like opens=\"member\", not \"2nd one\"."],
    [page(`<List of={bot.data("people")} opens>{(row) => <Text>{row.name}</Text>}</List>`), `opens is a Window's id, in quotes, like opens="member", not true.`],
    [windowed(`<List of={bot.data("cases", { member: row.user_id })} opens="member">{(row) => <Text>{row.what}</Text>}</List>`),
      "A window opened from a window can't open a third. Put what it would show in this window, or open it from the page."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
  // The problem is at the opens that names it.
  assert.equal(problem(page(PEOPLE)).line, 5);
  // A list without opens is the tree it was.
  const plain = compiled(page(`<List of={bot.data("people")}>{(row) => <Text>{row.name}</Text>}</List>`)).tree;
  assert.equal("kit" in plain, false);
});

test("a Window goes right inside the Page, with an id, a title and one template", () => {
  const content = `{(row) => <Text>{row.name}</Text>}`;
  const place = (parent: string) => `a Window goes right inside <Page>, not inside <${parent}>. Write it once, after the page's parts, and open it with opens="id" on a Table or List.`;
  const cases: Array<[string, string]> = [
    [page(`<Section><Window id="member" title="Member">${content}</Window></Section>`), place("Section")],
    [page(`<Tabs><Tab title="T"><Window id="member" title="Member">${content}</Window></Tab></Tabs>`), place("Tab")],
    [page(`<Tabs><Window id="member" title="Member">${content}</Window></Tabs>`), place("Tabs")],
    [button(`<Window id="member" title="Member">${content}</Window>`), place("Button")],
    [page(`<List of={bot.data("people")}>{(row) => <Window id="member" title="Member">${content}</Window>}</List>`), place("List")],
    [windowed(`<Window id="other" title="Other">${content}</Window>`),
      `a Window can't be inside a Window. Write each Window right inside <Page>, and open it with opens="id" on a Table or List.`],
    [page(`<Window title="Member">${content}</Window>`), `<Window> needs an id. <Window id="member" title="Member">. A Table or List opens it with opens="member".`],
    [page(`<Window id="member">${content}</Window>`), `<Window> needs a title, in quotes. <Window id="member" title="Member">. It is the window's name.`],
    [page(`<Window id="2 people" title="Member">${content}</Window>`),
      "a Window's id is a plain name, like \"member\". Use letters, digits, _ and - (up to 32, starting with a letter), not \"2 people\"."],
    [page(`<Window id="${"a".repeat(33)}" title="Member">${content}</Window>`),
      `a Window's id is a plain name, like "member". Use letters, digits, _ and - (up to 32, starting with a letter), not "${"a".repeat(33)}".`],
    [page(`<Window id="constructor" title="Member">${content}</Window>`), `a Window can't have the id "constructor". Give it another, like "member".`],
    [page(`<Window id={config.id} title="Member">${content}</Window>`), `a Window's id is fixed words, in quotes. Write id="member". A Table or List opens it with opens="member".`],
    [page(`<Window id="member" title={row.name}>${content}</Window>`),
      `a Window's title is fixed words, in quotes. Write title="Member". For a title from the row, write <Text title>{row.name}</Text> first in the Window.`],
    [page(`<Window id="member" title=" ">${content}</Window>`), `a Window's title is its name, in quotes, like title="Member", not " ".`],
    [page(`<Window id="member" title="Member">${content}</Window>\n<Window id="member" title="Again">${content}</Window>`), `two Windows have the id "member". Give each its own. For example, use id="member" and id="case".`],
    [page(`<Window id="member" title="Member"><Section><Text>a</Text></Section></Window>`),
      `a Window's content is one template. Write <Window id="member" title="Member">{(row) => <Section>…</Section>}</Window>. The row is the one that was pressed.`],
    [page(`<Window id="member" title="Member" />`), "<Window> needs its content. Write {(row) => <Section>…</Section>} as its child. The row is the one that was pressed."],
    [page(`<Window id="member" title="Member">${content}${content}</Window>`), "<Window> has one (row) => <…> template. Write one template, like {(row) => <Section><Text>{row.name}</Text></Section>}."],
    [page(`<Window id="member" title="Member" when={config.on}>${content}</Window>`), "a Window takes no when. It shows when a row is pressed. Put when on the parts inside, like <Text when={row.visible}>{row.name}</Text>."],
    [page(`<Window id="member" title="Member" size="lg">${content}</Window>`), "<Window> takes id, title, not \"size\". Leave that prop out. For example, write <Text>Hello</Text> for plain words."],
    [windowed(`<Tabs><Tab title="T"><Text>a</Text></Tab></Tabs>`), "a Window holds no Tabs. It is one row's record, read top to bottom. Use Sections with titles inside the Window. Write <Section title=\"Details\"><Text>{row.name}</Text></Section>."],
    [windowed(`<Section title="More"><Tabs><Tab title="T"><Text>a</Text></Tab></Tabs></Section>`),
      "a Window holds no Tabs. It is one row's record, read top to bottom. Use Sections with titles inside the Window. Write <Section title=\"Details\"><Text>{row.name}</Text></Section>."],
    [windowed(`<Settings />`), "Settings goes on the page, not in a Window. A Window is about one row, and settings are the whole bot's. Put <Settings /> in a Section on the page."],
  ];
  for (const [source, expected] of cases) assert.equal(problem(source).message, expected, source);
  // Eight Windows on a page, and no more.
  const windows = (count: number) => page(Array.from({ length: count }, (_, index) => `<Window id="w${index}" title="W">${content}</Window>`).join("\n"));
  assert.equal(compiled(windows(PAGE_LIMITS.windows)).tree.kit, 2);
  assert.equal(problem(windows(PAGE_LIMITS.windows + 1)).message, "a page has 8 Windows at most. Put some of the lists and their Windows on another page (ui/<id>.tsx). For example, move a list and its Window to ui/details.tsx.");
  // An id takes letters, digits, _ and -.
  compiled(page(`<Window id="case-2_b" title="Case">${content}</Window>`));
});

test("a Window reads only fields that the rows that open it have", () => {
  const rowsOf = (...fields: string[]) => ({ type: "array", items: { type: "object", properties: Object.fromEntries(fields.map(field => [field, {}])) } });
  const source = page(`<List of={bot.data("people")} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<Table of={bot.data("flagged").rows} paged opens="member" columns={[{ key: "name", label: "Name" }]} />
<Window id="member" title="Member">{(row) => (<Section><Person name={row.name} avatar={row.avatar} /><Stat label="Strikes" value={${PERSON}.strikes} /></Section>)}</Window>`);
  const input = { type: "object", properties: { page: { type: "integer" }, limit: { type: "integer" } } };
  const context = (people: string[], flagged: string[]): PageContext => ({
    data: {
      people: { output: rowsOf(...people) },
      flagged: { input, output: { type: "object", properties: { rows: rowsOf(...flagged), total: { type: "integer" } } } },
      person: { output: { type: "object", properties: { strikes: { type: "integer" } } } },
    },
  });
  const all = ["name", "avatar", "user_id"];
  assert.deepEqual(compiled(source, context(all, [...all, "text"])).warnings, []);
  // The second list that opens it has no avatar: the Window would show nothing there.
  const missing = problem(source, context(all, ["name", "user_id"]));
  assert.equal(missing.message,
    `the Window "member" reads row.avatar, and the rows of bot.data("flagged"), which opens it, have no "avatar" (fields name, user_id). Add it to that data's rows, or fetch it in the Window with bot.data. For example, return a name field and show <Text>{row.name}</Text>.`);
  assert.equal(missing.line, 7);
  // A field that is only a fetch's arg is read too.
  assert.equal(problem(source, context(["name", "avatar"], all)).message,
    `the Window "member" reads row.user_id, and the rows of bot.data("people"), which opens it, have no "user_id" (fields name, avatar). Add it to that data's rows, or fetch it in the Window with bot.data. For example, return a name field and show <Text>{row.name}</Text>.`);
  // Rows the bot doesn't describe are not checked against the Window: the page compiles, and the warnings are the ones
  // every undescribed data entry gets (they name the data, never the Window).
  const undescribed = compiled(source, { data: { people: {}, flagged: { input }, person: {} } }).warnings.map(warning => warning.message);
  assert.ok(undescribed.length > 0);
  for (const message of undescribed) assert.match(message, /Give bot\.data\("(people|flagged|person)"\) an output in ui\.data/, message);
  assert.deepEqual(compiled(source).warnings, []);
});

test("a Window nothing opens is a warning, and its parts count toward the page's limits", () => {
  const unopened = compiled(page(`<Window id="member" title="Member">{(row) => <Text>{row.name}</Text>}</Window>`));
  assert.deepEqual(unopened.warnings.map(warning => warning.message),
    [`nothing opens the Window "member". Add opens="member" to the Table or List whose rows open it, or take the Window out.`]);
  assert.equal(unopened.warnings[0]!.line, 5);
  // Page, List, its row's Text, Window, Section and 600 Texts.
  assert.match(problem(windowed("<Text>a</Text>".repeat(PAGE_LIMITS.nodes))).message, /the page has 605 components \(at most 600\)/);
  let deep = "<Text>a</Text>";
  for (let index = 0; index < PAGE_LIMITS.depth; index++) deep = `<Section>${deep}</Section>`;
  assert.match(problem(windowed(deep)).message, /nests more than 24 components deep/);
});

test("a Window's head reads the row: its first part, and the small Texts right after", () => {
  const HEAD = "the first part of a Window reads the row. It is the window's head, shown the moment the window opens. Small Texts right after it are part of the head. Read row.field here (return the field in the list's rows), or move this part further down.";
  const refused = [
    `<Person name={${PERSON}.name} />`,
    `<Person name={row.name} when={${PERSON}.known} />`,
    `<Text title>{${PERSON}.name}</Text>`,
    `<Text title>Case of {row.name}, {${PERSON}.strikes} strikes</Text>`,
    `<Text size="sm">{${PERSON}.joined}</Text>`,
    `<Person name={row.name} /><Text size="sm">{${PERSON}.joined}</Text>`,
    `<Text title>{row.name}</Text><Text size="sm">{row.tag}</Text><Text size="sm" when={${PERSON}.known}>{row.joined}</Text>`,
  ];
  for (const inside of refused) assert.equal(problem(windowed(inside)).message, HEAD, inside);
  // The content's root can be the head itself.
  assert.equal(problem(page(`${PEOPLE}\n<Window id="member" title="Member">{(row) => <Person name={${PERSON}.name} />}</Window>`)).message, HEAD);
  // The row and config are there the moment the window opens. Further down, a part reads what the Window fetches.
  const allowed = [
    `<Person name={row.name} detail={config.weekStart} /><Text>{${PERSON}.note}</Text>`,
    `<Person name={row.name} /><Text size="sm">{row.tag}</Text><Stat label="Strikes" value={${PERSON}.strikes} /><Text size="sm">{${PERSON}.joined}</Text>`,
    `<Text title>{row.name}</Text><Text size="sm" when={row.tag}>{row.tag}</Text><Text>{${PERSON}.note}</Text>`,
    `<Stat label="Strikes" value={${PERSON}.strikes} />`,
    `<Text>{${PERSON}.note}</Text>`,
    `<Section title="Record"><Text size="sm">{${PERSON}.joined}</Text></Section>`,
  ];
  for (const inside of allowed) assert.deepEqual(compiled(windowed(inside)).warnings, [], inside);
  // A root Section with a title is the first part itself, so the window's head is its title words.
  compiled(page(`${PEOPLE}\n<Window id="member" title="Member">{(row) => <Section title="Record"><Text size="sm">{${PERSON}.joined}</Text></Section>}</Window>`));
});

test("a title Text is a Window's first part, or no title", () => {
  const titled = compiled(windowed(`<Text title>Case of {row.name}</Text><Text>{row.note}</Text>`)).tree;
  onlyKnownShapes(titled);
  const first = childrenOf(childrenOf(titled.root)[1]!.row!)[0];
  assert.equal(JSON.stringify(first), `{"t":"Text","p":{"title":{"lit":true}},"c":[{"lit":"Case of "},{"row":["name"]}]}`);
  // The content's root can be the title itself.
  compiled(page(`${PEOPLE}\n<Window id="member" title="Member">{(row) => <Text title>{row.name}</Text>}</Window>`));
  const FIRST = "a Window's title Text is its first part. Put it first, right inside the Window's Section (one with no title), or make it a plain <Text>.";
  const refused = [
    `<Text>{row.note}</Text><Text title>{row.name}</Text>`,
    `<Text title>{row.name}</Text><Text title>{row.tag}</Text>`,
    `<Person name={row.name} /><Text title>{row.name}</Text>`,
    `<Section title="About"><Text title>{row.name}</Text></Section>`,
    `<Section><Text title>{row.name}</Text></Section>`,
  ];
  for (const inside of refused) assert.equal(problem(windowed(inside)).message, FIRST, inside);
  // In a root Section with a title, the Section is the first part.
  assert.equal(problem(page(`${PEOPLE}\n<Window id="member" title="Member">{(row) => <Section title="About"><Text title>{row.name}</Text></Section>}</Window>`)).message, FIRST);
  // In the row of a list inside the Window it is no window's title.
  assert.equal(problem(windowed(`<List of={bot.data("cases", { member: row.user_id })}>{(row) => <Text title>{row.what}</Text>}</List>`)).message, TITLE_PLACE);
  // The window draws its title its own way.
  assert.equal(problem(windowed(`<Text title size="sm">{row.name}</Text>`)).message, "a title Text takes no size. The window styles its title. Take size out. Write <Text title>Details</Text>.");
  // A Button in a Window, or in a row of a list in a Window, has its own window and its own title.
  compiled(windowed(`<Text title>{row.name}</Text>
<Button action={bot.method("ban")} args={{ user: row.user_id }} label="Ban" confirm="They are banned."><Text title>Ban {row.name}?</Text></Button>
<List of={bot.data("cases", { member: row.user_id })}>{(row) => (
  <Button action={bot.method("undo")} args={{ id: row.id }} label="Undo" confirm="It is taken back."><Text title>Undo {row.what}?</Text></Button>)}</List>`));
});

test("a Window's own level is not a row: a Section with a tone and a list go there, and not in a list's row", () => {
  const cases = `bot.data("cases", { member: row.user_id })`;
  compiled(windowed(`<Section tone="danger" title="Banned"><Text>{row.why}</Text></Section>`));
  assert.equal(problem(windowed(`<List of={${cases}}>{(row) => <Section tone="danger"><Text>{row.what}</Text></Section>}</List>`)).message,
    "A Section with a tone goes on the page or in a Window, not in a row. In a row, put the tone on a Text. Write <Text tone=\"warning\">Check this.</Text>.");
  assert.match(problem(windowed(`<List of={${cases}}>{(row) => <List of={bot.data("b")}>{(inner) => <Text>{inner.x}</Text>}</List>}</List>`)).message,
    /a List can't be inside a template/);
  assert.match(problem(windowed(`<List of={${cases}}>{(row) => <Table of={bot.data("b")} columns={[{ key: "x", label: "X" }]} />}</List>`)).message,
    /a Table can't be inside a template/);
});

test(`format="user" can't read a Window's own row; a list inside the Window still shows names with it`, () => {
  const refused = `format="user" can't read a Window's row. Show the person with <Person name={row.name} avatar={row.avatar} />, or return the name from the list's handler.`;
  // The two things the format is for, at the Window's own level: a Text's words and a Stat's value.
  assert.equal(problem(windowed(`<Text format="user">{row.user_id}</Text>`)).message, refused);
  assert.equal(problem(windowed(`<Stat label="Member" value={row.user_id} format="user" />`)).message, refused);
  // Words beside the id, a Section further in, a fact: each still reads the Window's own row.
  assert.equal(problem(windowed(`<Text>{row.name}</Text><Text format="user">by {row.mod_id}</Text>`)).message, refused);
  assert.equal(problem(windowed(`<Text>{row.name}</Text><Section title="Who"><Section title="By" fact><Text format="user">{row.mod_id}</Text></Section></Section>`)).message, refused);
  // The problem is on the part with the format.
  assert.equal(problem(windowed(`<Text>{row.name}</Text>\n<Text>Banned by</Text>\n<Text tone="muted" format="user">{row.mod_id}</Text>`)).line, 8);
  // A Button's own window, at the Window's level, reads the Window's row too.
  assert.equal(problem(windowed(`<Text>{row.name}</Text><Button action={bot.method("m")} args={{ member: row.user_id }} label="Ban" confirm="They can't join again.">
    <Text title>Ban {row.name}?</Text><Text format="user">{row.user_id}</Text></Button>`)).message, refused);
  // The Window's row is read with every other format, and a Person shows who it is.
  compiled(windowed(`<Person name={row.name} avatar={row.avatar} /><Text format="relative">{row.joined_at}</Text><Stat label="Strikes" value={row.strikes} format="number" />`));
  // What the Window fetched is not its row: the id there is not sent anywhere.
  compiled(windowed(`<Text>{row.name}</Text><Stat label="Banned by" value={${PERSON}.mod_id} format="user" /><Text format="user">{${PERSON}.mod_id}</Text>`));
  // A fixed id or a setting is not the row either.
  compiled(windowed(`<Text>{row.name}</Text><Text format="user">{config.owner}</Text><Stat label="Owner" value="100000000000000001" format="user" hint={row.name} />`));
  // Inside a list in the Window the part reads that list's row, as on the page: a Text's words, a Stat's value, a Table's column.
  const cases = `bot.data("cases", { member: row.user_id })`;
  const listed = compiled(windowed(`<Text>{row.name}</Text><List of={${cases}}>{(item) => (
    <Section><Text format="user">{item.mod_id}</Text><Stat label="By" value={item.mod_id} format="user" /></Section>)}</List>`)).tree;
  assert.deepEqual(partsOf(listed.root).filter(part => part.p?.format).map(part => [part.t, part.p!.format]), [["Text", { lit: "user" }], ["Stat", { lit: "user" }]]);
  compiled(windowed(`<Text>{row.name}</Text><Table of={${cases}} columns={[{ key: "mod_id", label: "By", format: "user" }]} />`));
  // On the page, a list's row is read with it as it always was.
  compiled(page(`<List of={bot.data("rows")}>{(row) => <Text format="user">{row.user_id}</Text>}</List>`));
});

test(`a row field shown with format="user" can't be sent by a Button or the Window it opens`, () => {
  const refused = (path = "user_id") => `row.${path} is shown with format="user", so the page gets "@name" in it, not the id, and this would send the name. Return the name in its own field and show that, or show the person with <Person name={row.name} avatar={row.avatar} />.`;
  const send = `<Button action={bot.method("m")} args={{ member: row.user_id }} label="Go" />`;
  const table = `<Table of={bot.data("people")} columns={[{ key: "user_id", label: "Member", format: "user" }]}>{(row) => <Section>
${send}
</Section>}</Table>`;
  assert.equal(problem(page(table)).message, refused());
  assert.equal(problem(page(table)).line, 6);
  // Text and Stat read the list's own row, including further inside a Section and after the Button.
  for (const shown of [`<Text format="user">by {row.user_id}</Text>`, `<Stat label="Member" value={row.user_id} format="user" />`]) {
    for (const inside of [`${shown}<Section>${send}</Section>`, `<Section>${send}</Section>${shown}`]) {
      assert.equal(problem(page(`<List of={bot.data("people")}>{(row) => <Section>${inside}</Section>}</List>`)).message, refused());
    }
    compiled(page(`<List of={bot.data("people")}>{(row) => <Section>${shown}${send.replace("row.user_id", "row.id")}</Section>}</List>`));
  }
  // Column keys keep the full path: sending the containing field sends the rewritten value too, but a sibling is separate.
  const dotted = table.replace(`key: "user_id"`, `key: "member.user_id"`);
  assert.equal(problem(page(dotted.replace("row.user_id", "row.member.user_id"))).message, refused("member.user_id"));
  assert.equal(problem(page(dotted.replace("row.user_id", "row.member"))).message, refused("member"));
  compiled(page(dotted.replace("row.user_id", "row.member.other_id")));
  // A Window sends the row of each list that opens it, even when the Table has no template of its own.
  const openers = [
    `<Table of={bot.data("people")} opens="member" columns={[{ key: "user_id", label: "Member", format: "user" }]} />`,
    PEOPLE.replace(`<Text>{row.name}</Text>`, `<Text format="user">{row.user_id}</Text>`),
  ];
  const fetch = `<Text>{row.name}</Text>
<Section title="Record"><Text>{
bot.data("person", { member: row.user_id }).name
}</Text></Section>`;
  for (const opener of openers) {
    assert.equal(problem(windowed(fetch, opener)).message, refused());
    assert.equal(problem(windowed(fetch, opener)).line, 8);
    assert.equal(problem(windowed(send, opener)).message, refused());
    assert.equal(problem(windowed(`<Text>{row.name}</Text><Section title="Act">${send}</Section>`, opener)).message, refused());
    // One safe opener does not make another opener's rewritten field safe.
    assert.equal(problem(windowed(fetch, `${PEOPLE}\n${opener}`)).message, refused());
    assert.equal(problem(windowed(fetch, `${opener}\n${PEOPLE}`)).message, refused());
    compiled(windowed(fetch.replace("row.user_id", "row.id") + send.replace("row.user_id", "row.id"), opener));
  }
  // Another field, or an id shown without the user format, still goes to the handler unchanged.
  compiled(page(table.replace("row.user_id", "row.id")));
  compiled(page(table.replace(`, format: "user"`, "")));
  compiled(page(`<List of={bot.data("people")}>{(row) => <Section><Text>{row.user_id}</Text>${send}</Section>}</List>`));
  compiled(windowed(fetch + send, PEOPLE));
  // Different data names stay separate. The same name in the inner list rewrites the opener's row too.
  const inner = `${send}<List of={bot.data("cases", { member: row.user_id })}>{(row) => <Text format="user">{row.user_id}</Text>}</List>`;
  compiled(windowed(inner));
  assert.equal(problem(windowed(inner.replace('bot.data("cases"', 'bot.data("people"'))).message, refused());
  // Nor does a Button inside that list send the Window's row, whose opener does rewrite user_id.
  compiled(windowed(`<List of={bot.data("cases", { member: row.id })}>{(row) => ${send}}</List>`, openers[0]));
});

test("a third Button in a Table's row is a warning", () => {
  const go = `<Button action={bot.method("m")} args={{ id: row.id }} label="Go" />`;
  const table = (buttons: number) => page(`<Table of={bot.data("rows")} columns={[{ key: "name", label: "Name" }]}>{(row) => (
  <Section>${go.repeat(buttons)}</Section>)}</Table>`);
  const warnings = (source: string) => compiled(source).warnings.map(warning => warning.message);
  assert.deepEqual(warnings(table(1)), []);
  assert.deepEqual(warnings(table(2)), []);
  assert.deepEqual(warnings(table(3)), ["A Table row has room for two buttons. Put the rest in the row's window, or use a List. For example, put the extra Button in <Window id=\"member\" title=\"Member\">."]);
  // Said once, however many there are.
  assert.deepEqual(warnings(table(6)), ["A Table row has room for two buttons. Put the rest in the row's window, or use a List. For example, put the extra Button in <Window id=\"member\" title=\"Member\">."]);
  assert.equal(compiled(table(3)).warnings[0]!.line, 6);
  // A List's row is as tall as it needs to be.
  assert.deepEqual(warnings(page(`<List of={bot.data("rows")}>{(row) => (<Section>${go.repeat(7)}</Section>)}</List>`)), []);
  // In a Window too: the Table's row is counted, the Window's own Buttons are not.
  const inWindow = (buttons: number) => windowed(`${go.repeat(4)}<Table of={bot.data("cases", { member: row.user_id })} columns={[{ key: "what", label: "What" }]}>{(row) => (
  <Section>${go.repeat(buttons)}</Section>)}</Table>`);
  assert.deepEqual(warnings(inWindow(2)), []);
  assert.deepEqual(warnings(inWindow(3)), ["A Table row has room for two buttons. Put the rest in the row's window, or use a List. For example, put the extra Button in <Window id=\"member\" title=\"Member\">."]);
});


test("paged alone and filters alone each mark the page as kit 2", () => {
  const paged = page(`<List of={bot.data("cases").rows} paged>{(row) => <Text>{row.name}</Text>}</List>`);
  const filters = page(`<List of={bot.data("cases")} filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}>{(row) => <Text>{row.name}</Text>}</List>`);
  assert.equal(compiled(paged).tree.kit, 2);
  assert.equal(compiled(filters).tree.kit, 2);
});

test("a paged fetch is refused when its handler omits input, or declares an empty input (review F2)", () => {
  const source = page(`<List of={bot.data("cases").rows} paged>{(row) => <Text>{row.name}</Text>}</List>`);
  for (const input of [undefined, { type: "object", properties: {} }]) {
    const result = compilePage("ui/index.tsx", source, { data: { cases: { access: "member", ...(input ? { input } : {}) } } });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.problems[0]!.message, "bot.data(\"cases\") sends page, and ui.data.cases.input doesn't take it. Add page (a whole number) to its input's properties. A paged list's handler declares q, page, limit and each filter in input. For example, declare an input property like { page: { type: \"integer\" } }.");
    assert.deepEqual([result.problems[0]!.path, result.problems[0]!.line, result.problems[0]!.column], ["ui/index.tsx", 5, 11]);
    assert.equal(result.warnings.filter(warning => /input doesn't list page, limit/.test(warning.message)).length, 1);
  }
  // Search has no first literal value. Its missing input name still warns, including with DEFAULT_INPUT.
  const search = page(`<List of={bot.data("cases")} search="Search">{(row) => <Text>{row.name}</Text>}</List>`);
  assert.match(compiled(search, { data: { cases: {} } }).warnings.find(warning => /input/.test(warning.message))!.message, /input doesn't list q/);
});

test("fetch literals, including list defaults and filter first choices, must fit the handler's input", () => {
  const context = (properties: Record<string, unknown>): PageContext => ({ data: { cases: { input: { type: "object", properties } } } });
  const fixed = (args: string) => page(`<Text>{bot.data("cases", ${args})}</Text>`);
  const paged = page(`<List of={bot.data("cases").rows} paged>{(row) => <Text>{row.name}</Text>}</List>`);
  const filters = page(`<List of={bot.data("cases")} filters={[{ name: "kind", label: "Kind", choices: [{ label: "All", value: "all" }, { label: "Mine", value: "mine" }] }]}>{(row) => <Text>{row.name}</Text>}</List>`);
  const cases: Array<[string, PageContext, string]> = [
    [fixed('{ view: "open" }'), context({}), "view"],
    [fixed('{ page: "1" }'), context({ page: { type: "integer" } }), "page"],
    [fixed('{ limit: 101 }'), context({ limit: { type: "integer", maximum: 100 } }), "limit"],
    [fixed('{ options: { who: 3 } }'), context({ options: { type: "object", properties: { who: { type: "string" } } } }), "options"],
    [fixed('{ ids: [1, "two"] }'), context({ ids: { type: "array", items: { type: "integer" } } }), "ids"],
    [paged, context({ page: { type: "integer" } }), "limit"],
    [paged, context({ page: { type: "integer" }, limit: { type: "integer", maximum: 10 } }), "limit"],
    [filters, context({}), "kind"],
    [filters, context({ kind: { type: "string", enum: ["mine"] } }), "kind"],
  ];
  for (const [source, declared, arg] of cases) {
    const refused = problem(source, declared);
    assert.match(refused.message, new RegExp(`sends ${arg}, and ui.data.cases.input doesn't take it\\.`));
    assert.match(refused.message, /input's properties/);
    assert.equal(refused.line, 5);
  }
  compiled(fixed('{ page: 1, ids: [1, 2] }'), context({ page: { type: "integer" }, ids: { type: "array", items: { type: "integer" } } }));
  compiled(paged, context({ page: { type: "integer" }, limit: { type: "integer" } }));
  compiled(filters, context({ kind: { type: "string", enum: ["all", "mine"] } }));
  // Dynamic values are checked at call time, even if input requires them.
  compiled(fixed('{ page: config.page }'), context({ page: { type: "integer" } }));
  compiled(windowed(`<Text>{row.name}</Text><Text>{bot.data("cases", { member: row.user_id, view: "open" })}</Text>`), {
    data: { people: {}, cases: { input: { type: "object", properties: { member: { type: "string" }, view: { type: "string" } }, required: ["member"] } } },
  });
});

// Every kit uses the same wire shapes. Discover every fixture so a new one cannot miss the compatibility check.
test("all kit 2, kit 3 and kit 4 fixtures keep their exact bytes and only known wire shapes", () => {
  for (const kit of [2, 3, 4]) {
    for (const file of readdirSync(new URL(`./fixtures/pages/kit${kit}/`, import.meta.url)).filter(file => file.endsWith(".tsx.txt"))) {
      const name = file.slice(0, -8);
      const result = compiled(fixtureText(`kit${kit}/${file}`), {}, `ui/${name}.tsx`);
      assert.equal(bytesOf(result.tree), fixtureText(`kit${kit}/${name}.json`), file);
      onlyKnownShapes(result.tree);
      assert.equal(result.tree.v, 1);
      if (kit === 3) assert.equal(result.tree.kit, 3, file);
      assert.deepEqual(Object.keys(result.tree).filter(key => !["v", "kit", "id", "title", "order", "activity", "access", "refresh", "data", "methods", "configKeys", "sourceHash", "root"].includes(key)), []);
    }
  }
});

test("kit 5 fixtures keep their exact bytes and use only the known wire shapes", () => {
  for (const file of readdirSync(new URL("./fixtures/pages/kit5/", import.meta.url)).filter(file => file.endsWith(".tsx.txt") && !file.startsWith("refuse-"))) {
    const name = file.slice(0, -8);
    // The web's renderer tests draw these same `.json` trees (web/src/pages/discord/bot/page/kit5-fixtures.test.tsx).
    const result = compiled(fixtureText(`kit5/${file}`), {}, `ui/${name}.tsx`);
    assert.equal(bytesOf(result.tree), fixtureText(`kit5/${name}.json`), file);
    onlyKnownShapes(result.tree);
    assert.equal(result.tree.v, 1);
    assert.equal(result.tree.kit, file === "kit4-only.tsx.txt" ? 4 : 5);
  }
});

const fieldPage = (type: string, more = "", container: "Form" | "Button" = "Form") => page(
  `<${container} action={bot.method("save")}${container === "Button" ? ' label="Save" confirm="Save these settings?"' : ""}><Field name="choice" label="Choice" type="${type}" ${more} /></${container}>`);

test("progress columns are bounded on the whole page, not only in one Table", () => {
  const table = `<Table of={bot.data("rows")} columns={[{ key: "a", label: "A", progress: "m" }, { key: "b", label: "B", progress: "m" }, { key: "c", label: "C", progress: "m" }]} />`;
  const page2 = (body: string) => `import { Page, Table, bot } from "@camel/ui";\nexport default (<Page title="T">${body}</Page>);`;
  assert.equal(compiled(page2(table.repeat(2)), { data: { rows: {} } }).tree.kit, 3);
  const found = problem(page2(table.repeat(3)), { data: { rows: {} } });
  assert.equal(found.code, "page_progress_columns");
  assert.match(found.message, /8 progress columns at most/);
});

test("an empty channelTypes is refused: the field could never be filled", () => {
  const found = problem(fieldPage("channel", "channelTypes={[]}"), { methods: { save: { access: "guildAdmin" } } });
  assert.equal(found.code, "channel_types");
});

test("a page Field's channelTypes may name threads; a config setting's kinds still may not", () => {
  for (const kinds of ['["thread"]', '["text", "thread"]']) {
    const result = compiled(fieldPage("channel", `channelTypes={${kinds}}`), { methods: { save: { access: "guildAdmin" } } });
    assert.deepEqual(partsOf(result.tree.root).find(node => node.t === "Field")!.p!.channelTypes, { lit: JSON.parse(kinds) });
  }
  const refused = problem(fieldPage("channel", 'channelTypes={["threads"]}'), { methods: { save: { access: "guildAdmin" } } });
  assert.equal(refused.code, "channel_types");
  assert.match(refused.message, /"category", "thread"\./);
  assert.equal(ConfigSchemaSchema.safeParse({ c: { type: "channel", label: "C", default: "", channelTypes: ["thread"] } }).success, false);
  assert.equal(ConfigSchemaSchema.safeParse({ c: { type: "channels", label: "C", default: [], channelTypes: ["text", "thread"] } }).success, false);
});

test("new field types and props alone select kit 3, while old types and numeric bounds stay unchanged", () => {
  for (const type of ["channel", "role", "member", "date", "datetime"]) {
    const result = compiled(fieldPage(type));
    assert.equal(result.tree.kit, 3, type);
    assert.deepEqual(result.methodFields.map(({ source, ...field }) => field), [{ method: "save", name: "choice", type, multiple: false }]);
  }
  for (const type of ["select", "channel", "role", "member"]) for (const max of ["", "max={1}", "max={25}"]) {
    const result = compiled(fieldPage(type, `multiple ${max}`));
    assert.equal(result.tree.kit, 3);
    assert.equal(result.methodFields[0]!.multiple, true);
    const field = partsOf(result.tree.root).find(node => node.t === "Field")!;
    assert.deepEqual(field.p!.multiple, { lit: true });
    if (!max) assert.equal(field.p!.max, undefined);
  }
  assert.equal(compiled(fieldPage("text", "max={4000}")).tree.kit, undefined);
  assert.equal(compiled(fieldPage("number", "min={-0.5} max={9000.5}")).tree.kit, undefined);
  assert.equal(compiled(fieldPage("select", "multiple")).tree.kit, 3);
});

test("picker access follows the method, including Button windows and row templates", () => {
  for (const type of ["channel", "role", "member"]) for (const container of ["Form", "Button"] as const) {
    const source = fieldPage(type, "", container);
    const found = problem(source, { methods: { save: { access: "member" } } });
    assert.equal(found.code, "picker_access");
    assert.equal(found.part, "Field");
    assert.match(found.message, /access: "guildAdmin"/);
    // The way out for members says the method checks what came back: a text Field is never checked by the server.
    assert.match(found.message, /check in the method that what came back belongs to call\.guild\.id/);
    // Page access does not grant rights to a public method.
    assert.equal(problem(source.replace('title="Test"', 'title="Test" access="owner"'), { methods: { save: { access: "member" } } }).code, "picker_access");
    for (const access of ["owner", "guildAdmin", undefined] as const) compiled(source, { methods: { save: { access } } });
    const form = source.slice(source.indexOf(`<${container} action`), source.indexOf(`</${container}>`) + container.length + 3);
    assert.equal(problem(page(`<List of={bot.data("rows")}>{(row) => ${form}}</List>`), { methods: { save: { access: "member" } } }).code, "picker_access");
    assert.equal(problem(windowed(form), { methods: { save: { access: "member" } } }).code, "picker_access");
  }
  for (const type of ["date", "datetime", "text", "number", "boolean", "select"]) compiled(fieldPage(type, type === "select" ? "multiple" : ""), { methods: { save: { access: "member" } } });
});

test("kit 3 refuses invalid combinations with a stable code and the part and prop", () => {
  const chart = (props: string) => page(`<Chart of={bot.data("rows")} x="name" ${props} />`);
  const column = (props: string) => page(`<Table of={bot.data("rows")} columns={[{ key: "points", label: "Progress", ${props} }]} />`);
  const cases: Array<[string, string, string, string | undefined]> = [
    [fieldPage("bogus"), "field_type", "Field", "type"],
    ...["number", "boolean", "date", "datetime"].map(type => [fieldPage(type, "multiple"), "field_multiple", "Field", "multiple"] as [string, string, string, string]),
    ...[0, -1, 26, 1.5].map(max => [fieldPage("role", `multiple max={${max}}`), "field_multiple_max", "Field", "max"] as [string, string, string, string]),
    [fieldPage("role", "multiple={true}"), "bare_prop", "Field", "multiple"],
    [fieldPage("channel", 'channelTypes={["threads"]}'), "channel_types", "Field", "channelTypes"],
    [fieldPage("channel", 'channelTypes="text"'), "channel_types", "Field", "channelTypes"],
    [fieldPage("channel", "channelTypes={config.types}"), "prop_literal", "Field", "channelTypes"],
    [fieldPage("role", 'channelTypes={["text"]}'), "field_channel_types", "Field", "channelTypes"],
    [page('<Progress />'), "required_prop", "Progress", undefined],
    [page('<Progress value="ten" />'), "prop_number", "Progress", "value"],
    [page('<Progress value={1} max="ten" />'), "prop_number", "Progress", "max"],
    [page('<Progress value={1} tone="pink" />'), "tone_value", "Progress", "tone"],
    [page('<Message />'), "required_prop", "Message", undefined],
    [page('<Message of={bot.data("hello").content + "!"} />'), "compute", "Message", "of"],
    [column('progress: ""'), "column_field", "Table", "columns"],
    [column('progress: true'), "column_field", "Table", "columns"],
    [column('progress: "goal", avatar: "picture"'), "column_kind", "Table", "columns"],
    [column('progress: "goal", format: "number"'), "column_format", "Table", "columns"],
    [column('progress: "goal", message: "message_id"'), "column_message", "Table", "columns"],
    [chart('kind="donut" y={["entries"]}'), "donut_series", "Chart", "y"],
    [chart('kind="donut" y={["a", "b"]}'), "donut_series", "Chart", "y"],
    [chart('kind="line" y={["a", "b"]} stacked'), "stacked_kind", "Chart", "stacked"],
    [chart('kind="donut" y="a" stacked'), "stacked_kind", "Chart", "stacked"],
    [chart('kind="bar" y="a" stacked'), "stacked_series", "Chart", "y"],
    [chart('kind="bar" y={["a"]} stacked'), "stacked_series", "Chart", "y"],
    [chart('kind="bar" y={["a", "b", "c", "d", "e"]} stacked'), "chart_series_limit", "Chart", "y"],
    [chart('kind="bar" y={["a", "b"]} stacked={true}'), "bare_prop", "Chart", "stacked"],
    [page('<Section fold />'), "fold_title", "Section", "fold"],
    [page('<Section title=" " fold />'), "fold_title", "Section", "fold"],
    [page('<Section title="Rules" fold fact><Text>Be kind.</Text></Section>'), "fold_conflict", "Section", "fold"],
    [page('<Section title="Rules" tone="warning" fold />'), "fold_conflict", "Section", "fold"],
    [page('<Section title="Rules" fold={true} />'), "bare_prop", "Section", "fold"],
    [page('<Section icon="users" />'), "icon_title", "Section", "icon"],
    [page('<Section title=" " icon="users" />'), "icon_title", "Section", "icon"],
    [page('<Section title="Members" icon="users" fact><Text>10</Text></Section>'), "icon_fact", "Section", "icon"],
    [page('<Stat label="Members" value={10} icon="made-up" />'), "icon_name", "Stat", "icon"],
    [page('<Progress value={10} icon={config.icon} />'), "prop_literal", "Progress", "icon"],
  ];
  for (const [source, code, part, prop] of cases) {
    const found = problem(source);
    assert.deepEqual([found.code, found.part, found.prop], [code, part, prop], source);
  }
  const missing = problem(column('progress: "missing"'), { data: { rows: { output: { type: "array", items: { type: "object", properties: { points: {} } } } } } });
  assert.equal(missing.code, "unknown_field");
  assert.match(missing.message, /"missing"/);
});

test("Chart names are optional kit 3 literal labels for one or several y fields", () => {
  for (const kind of ["line", "bar"]) {
    const chart = (y: string, names = "", stacked = "") => page(`<Chart of={bot.data("rows")} kind="${kind}" x="day" y=${y} ${names} ${stacked} />`);
    assert.equal(compiled(chart('"warns"')).tree.kit, undefined);
    const cases: Array<[string, Record<string, string>]> = [
      ['"warns"', { warns: "Warnings" }],
      ['["warns"]', { warns: "W" }],
      ['["warns", "mutes", "bans"]', { warns: "Warnings", mutes: "Mutes", bans: "Bans" }],
      ['["warns", "mutes"]', { mutes: "x".repeat(40) }],
      ['"warns"', {}],
      ['"totals.warns"', { "totals.warns": "Warnings" }],
      ['"toString"', { toString: "Warnings" }],
    ];
    for (const [y, names] of cases) {
      const tree = compiled(chart(`{${y}}`, `names={${JSON.stringify(names)}}`)).tree;
      assert.equal(tree.kit, 3);
      assert.equal(tree.v, 1);
      assert.deepEqual(childrenOf(tree.root)[0]!.p!.names, { lit: names });
      onlyKnownShapes(tree);
    }
    if (kind === "bar") assert.equal(compiled(chart('{["warns", "mutes"]}', 'names={{ warns: "Warnings" }}', "stacked")).tree.kit, 3);
  }
});

test("Chart names refuse keys outside y and give the declared fields and a working example", () => {
  for (const y of ['"warns"', '["warns", "mutes", "bans"]', '"totals.warns"']) {
    const found = problem(page(`<Chart names={{ other: "Other" }} of={bot.data("rows")} kind="line" x="day" y={${y}} />`));
    assert.deepEqual([found.code, found.part, found.prop], ["chart_names_key", "Chart", "names"]);
    assert.match(found.message, /key "other" is not in y/);
    const fields: string | string[] = JSON.parse(y);
    for (const field of typeof fields === "string" ? [fields] : fields) assert.ok(found.message.includes(JSON.stringify(field)));
    assert.match(found.message, /For example, write names=\{\{ "/);
  }
  // A field present in the data still cannot label a series this chart does not plot.
  const found = problem(page('<Chart of={bot.data("rows")} kind="bar" x="day" y="warns" names={{ mutes: "Mutes" }} />'), {
    data: { rows: { output: { type: "array", items: { type: "object", properties: { day: {}, warns: {}, mutes: {} } } } } },
  });
  assert.equal(found.code, "chart_names_key");
});

test("Chart names require a literal object with 1 to 40 characters of fixed words per value", () => {
  const chart = (names: string) => page(`<Chart of={bot.data("rows")} kind="bar" x="day" y="warns" ${names} />`);
  for (const names of ["names", 'names="Warnings"', 'names={null}', 'names={false}', 'names={1}', 'names={[]}', 'names={["Warnings"]}', 'names={config.names}', 'names={bot.data("labels")}', 'names={{ warns }}', 'names={{ warns() {} }}']) {
    const found = problem(chart(names));
    assert.deepEqual([found.code, found.part, found.prop], ["chart_names_object", "Chart", "names"], names);
    assert.match(found.message, /names=\{\{ warns: "Warnings" \}\}/);
  }
  for (const value of ['""', '"   "', JSON.stringify("x".repeat(41)), '0', 'true', 'null', '[]', '{}', 'config.label', 'bot.data("labels").warns', 'row.label', '"Warn" + "ings"', '`Warnings`']) {
    const found = problem(chart(`names={{ warns: ${value} }}`));
    assert.deepEqual([found.code, found.part, found.prop], ["chart_names_words", "Chart", "names"], value);
    assert.match(found.message, /1 to 40 characters of fixed words/);
    assert.match(found.message, /names=\{\{ "warns": "Warnings" \}\}/);
  }
  for (const [entries, code] of [
    ['...config.names', "spread"], ['[config.key]: "Warnings"', "computed_key"],
    ['__proto__: "Warnings"', "reserved_key"], ['constructor: "Warnings"', "reserved_key"],
    ['warns: "Warnings", warns: "Other"', "duplicate_key"],
  ]) assert.equal(problem(chart(`names={{ ${entries} }}`)).code, code);
});

test("a donut names its slices with x and refuses names even when the map is empty", () => {
  for (const names of ['{ count: "Entries" }', '{}']) {
    const found = problem(page(`<Chart of={bot.data("entries")} kind="donut" x="name" y="count" names={${names}} />`));
    assert.deepEqual([found.code, found.part, found.prop], ["chart_names_donut", "Chart", "names"]);
    assert.match(found.message, /names its slices with x\. Remove names\./);
  }
});

test("the icon list is fixed and available on all three parts", () => {
  assert.equal(new Set(PAGE_ICONS).size, PAGE_ICONS.length);
  for (const icon of PAGE_ICONS) {
    for (const body of [`<Stat label="Members" value={1} icon="${icon}" />`, `<Progress value={1} icon="${icon}" />`, `<Section title="Members" icon="${icon}" />`]) {
      const tree = compiled(page(body)).tree;
      assert.equal(tree.kit, 3);
      assert.deepEqual(childrenOf(tree.root)[0]!.p!.icon, { lit: icon });
    }
    assert.ok(problem(page('<Progress value={1} icon="missing" />')).message.includes(`"${icon}"`));
  }
});

test("did-you-mean refusals work in imports, tags and props", () => {
  const names = { ProgressBar: "Progress", Meter: "Progress", Accordion: "Section", Collapsible: "Section", Details: "Section", Embed: "Message", MessagePreview: "Message", Badge: "Tag", Icon: 'icon="users"', PieChart: 'kind="donut"', Select: "Field", Input: "Field" };
  for (const [name, example] of Object.entries(names)) {
    for (const source of [page(`<${name} />`), `import { Page, ${name} } from "@camel/ui"; export default <Page title="Test"><${name} /></Page>;`]) {
      const found = problem(source);
      assert.equal(found.code, "unknown_part");
      assert.equal(found.part, name);
      assert.ok(found.message.includes(example), found.message);
    }
  }
  for (const prop of ["collapsible", "collapsed"]) {
    const found = problem(page(`<Section ${prop} />`));
    assert.equal(found.code, "unknown_prop");
    assert.equal(found.prop, prop);
    assert.match(found.message, /<Section title="Rules" fold>/);
  }
  assert.match(problem(page('<Chart of={bot.data("rows")} kind="pie" x="name" y="count" />')).message, /kind="donut"/);
});

test("refusal records sanitize unknown names and retain the nearest part for old checks", () => {
  for (const tag of ["div", "ui.Card", "Secret-Thing", `A${"a".repeat(32)}`]) assert.equal(problem(page(`<${tag} />`)).part, "other");
  assert.equal(problem(page('<KnownGuess />')).part, "KnownGuess");
  for (const prop of ["data-secret", "bad:prop", `p${"a".repeat(32)}`]) {
    const found = problem(page(`<Text ${prop}="hidden">a</Text>`));
    assert.equal(found.part, "Text");
    assert.equal(found.prop, "other");
  }
  for (const prop of ["constructor", "toString", "hasOwnProperty"]) {
    const found = problem(page(`<Text ${prop}="hidden">a</Text>`));
    assert.deepEqual([found.code, found.part, found.prop], ["unknown_prop", "Text", prop]);
  }
  const found = problem(page('<Stat label="Points" value={2 + 2} />'));
  assert.deepEqual({ code: found.code, part: found.part, prop: found.prop }, { code: "compute", part: "Stat", prop: "value" });
  assert.equal(problem("export default (<Page", {}).code, "parse");
  assert.equal(problem("", {}, "wrong.tsx").code, "page_path");
  assert.equal(problem("x".repeat(PAGE_LIMITS.sourceBytes + 1)).code, "source_bytes");
});


test("kit 3 survives later kit 2 parts and folds also work in table row templates", () => {
  const tree = compiled(page('<Table of={bot.data("rows")} columns={[{ key: "name", label: "Name" }]}>{(row) => <Section title={row.name} fold><Progress value={row.points} max={row.goal} /><Message of={row.message} /></Section>}</Table><Text quote>Words</Text><Person name="Ada" />')).tree;
  assert.equal(tree.kit, 3);
  onlyKnownShapes(tree);
  assert.deepEqual(childrenOf(tree.root)[0]!.row!.p, { title: { row: ["name"] }, fold: { lit: true } });
});

const problems = (source: string, context: PageContext = {}) => {
  const result = compilePage("ui/index.tsx", source, context);
  assert.equal(result.ok, false, source);
  if (result.ok) throw new Error("expected problems");
  return result.problems;
};

test("independent problems are collected across siblings and refused subtrees are skipped", () => {
  const source = page(`<Section fold><Stat /></Section>
    <Stat label="Points" value={1 + 1} />
    <Section><Text color="red">Bad</Text><Progress /></Section>
    <Form action={bot.method("save")}><Field name="a" label="A" type="user" /><Field name="b" label="B" type="emojis" /></Form>
    <Button action={bot.method("save")} label="Save"><Field /></Button>
    <Text>Still checked</Text><List of={bot.data("rows")} columns={4}>{(row) => <Unknown />}</List>`);
  const found = problems(source);
  assert.deepEqual(found.map(item => [item.code, item.part, item.prop]), [
    ["fold_title", "Section", "fold"], ["compute", "Stat", "value"], ["unknown_prop", "Text", "color"],
    ["required_prop", "Progress", undefined], ["field_type", "Field", "type"], ["field_type", "Field", "type"],
    ["button_confirm", "Button", undefined], ["list_columns", "List", "columns"],
  ]);
  assert.ok(found.every(item => item.path === "ui/index.tsx" && item.line >= 5));
});

test("one import problem lists every unknown name and their uses do not cascade", () => {
  const found = problems(`import { Page, Text, Grid, Card, Timer, UnknownThing } from "@camel/ui";
    export default <Page title="Test"><Grid><Stat /></Grid><Card /><Timer /><UnknownThing /><Text bad /></Page>;`);
  assert.deepEqual(found.map(item => item.code), ["unknown_part", "unknown_prop"]);
  for (const name of ["Grid", "Card", "Timer", "UnknownThing"]) assert.ok(found[0]!.message.includes(`"${name}"`));
  for (const example of ['columns={2}', 'columns={3}', 'format="relative"']) assert.ok(found[0]!.message.includes(example));
  for (const source of [
    'import { Page, Text } from "elsewhere"; export default <Page title="Test"><Text /></Page>;',
    'import { Page, Text as Words } from "@camel/ui"; export default <Page title="Test"><Words /><Words /></Page>;',
    'import * as ui from "@camel/ui"; export default <ui.Page title="Test"><ui.Text /></ui.Page>;',
  ]) assert.equal(problems(source).length, 1, source);
});

test("refused Windows, templates and partial fetches produce no follow-on problems", () => {
  const opener = '<List of={bot.data("rows")} opens="constructor">{(row) => <Text>{row.name}</Text>}</List>';
  assert.deepEqual(problems(page(`${opener}${opener}<Window id="constructor" title="Bad">{(row) => <Unknown />}</Window>`)).map(item => item.code), ["window_id"]);
  for (const id of ["bad id", "bad/id", "a".repeat(33)]) {
    const named = opener.replace('opens="constructor"', `opens="${id}"`);
    assert.deepEqual(problems(page(`${named}${named}<Window id="${id}" title="Bad">{(row) => <Unknown />}</Window>`)).map(item => item.code), ["window_id"]);
  }
  const goodId = opener.replace('opens="constructor"', 'opens="details"');
  assert.deepEqual(problems(page(`${goodId}<Window id="details" title="Details">{(row) => <Text title>{bot.data("secret").name}</Text>}</Window>`)).map(item => item.code), ["window_head_data"]);
});

test("recovery rolls back partial references and avoids empty-container cascades", () => {
  const found = problems(page(`<Stat label={bot.data("bad", { x: 1 }).name} value={1 + 1} />
    <Text>{bot.data("good").name}</Text><Text>{bot.data("good").missing}</Text>
    <List of={bot.data("good")}>{(row) => <Unknown />}</List>
    <Section fact title="Fact"><Unknown /></Section>
    <Window id="detail" title="Detail">{(row) => <Unknown />}</Window>`), {
      data: { bad: {}, good: { output: { type: "object", properties: { name: {} } } } },
    });
  assert.deepEqual(found.map(item => item.code), ["compute", "unknown_field", "unknown_part", "unknown_part", "unknown_part"]);
  assert.deepEqual(problems(fieldPage("role"), { methods: { save: { access: "member" } } }).map(item => item.code), ["picker_access"]);
  const fields = page('<Form action={bot.method("save")}><Field name="a" label="A" type="role" /><Field name="b" label="B" type="channel" /></Form>');
  assert.deepEqual(problems(fields, { methods: { save: { access: "member" } } }).map(item => item.code), ["picker_access", "picker_access"]);
});

test("a page reports 20 problems and one final marker only when there are more", () => {
  for (const count of [1, 19, 20, 21, 50]) {
    const found = problems(page('<Text unknown>Words</Text>'.repeat(count)));
    assert.equal(found.length, Math.min(count, 21));
    assert.ok(found.slice(0, 20).every(item => item.code === "unknown_prop"));
    if (count > 20) assert.deepEqual(found.at(-1), {
      path: "ui/index.tsx", line: 5, column: found.at(-1)!.column, code: "more_problems", part: "Page",
      message: "There are more problems. Fix these first.",
    });
  }
});

/** A compile's problem codes and how long it took. */
function timedCodes(source: string, context: PageContext = {}): { codes: string[]; ms: number } {
  const start = performance.now();
  const result = compilePage("ui/index.tsx", source, context);
  const ms = performance.now() - start;
  return { codes: result.ok ? [] : result.problems.map(item => item.code), ms };
}
const count = (codes: readonly string[], code: string) => codes.filter(item => item === code).length;
const range = (length: number) => Array.from({ length }, (_, index) => index);
const rowsOf = (fields: readonly string[]) => ({ type: "array", items: { type: "object", properties: Object.fromEntries(fields.map(field => [field, {}])) } });

test("a crafted page can't hold the check: repeats count, and each read and send is checked once (security B2, finding 1)", () => {
  const userColumn = (of = 'bot.data("a")', key = "uid") => `<Table of={${of}} columns={[{ key: "${key}", label: "U", format: "user" }]} />`;
  const opener = (of = 'bot.data("a")', id = "w") => `<Table of={${of}} columns={[{ key: "name", label: "N" }]} opens="${id}" />`;
  const button = (args: string) => `<Button action={bot.method("m")} label="Go" args={{ ${args} }} />`;
  const window = (inside: string, id = "w") => `<Window id="${id}" title="W">{(row) => <Section>${inside}</Section>}</Window>`;
  const cases: Array<{ name: string; source: string; context?: PageContext; check: (codes: string[]) => void }> = [
    {
      // The review's page: 700 Lists open one Window whose Button sends a shown user field 700 times. It took 35 s.
      name: "review", source: page(`${range(700).map(() => '<List of={bot.data("a")} opens="w">{(r) => <Text>x</Text>}</List>').join("\n")}
${userColumn()}\n${window(button(range(700).map(index => `a${index}: row.uid`).join(", ")))}`),
      check: codes => assert.deepEqual(codes, ["nodes_limit"]),
    },
    {
      // The same under the node limit: Tables open the Window. The send is one place, refused once.
      name: "review under the node limit", source: page(`${range(590).map(() => opener()).join("\n")}\n${userColumn()}
${window(button(range(700).map(index => `a${index}: row.uid`).join(", ")))}`),
      check: codes => assert.equal(count(codes, "user_name_sent"), 1),
    },
    {
      // Openers with rows of their own, each shown as a user on another field; 1,300 sends that match none, then one that does.
      name: "many openers", source: page(`${range(240).map(index => opener(`bot.data("a").p${index}`)).join("\n")}
${range(240).map(index => userColumn(`bot.data("a").p${index}`)).join("\n")}
${window(`${button(range(1300).map(index => `v${index}: row.v${index}`).join(", "))}${button("uid: row.uid")}`)}`),
      check: codes => assert.equal(count(codes, "user_name_sent"), 1),
    },
    {
      // Eight Windows, 40 openers each; each Window's last opener has its rows' uid shown, so each Window's one send of it is refused.
      name: "many Windows", source: page(`${range(8).map(id => range(40).map(index => opener(`bot.data("a").w${id}r${index}`, `w${id}`)).join("\n")).join("\n")}
${range(8).map(id => userColumn(`bot.data("a").w${id}r39`)).join("\n")}
${range(8).map(id => window(`${button(range(150).map(index => `s${index}: row.s${index}`).join(", "))}${button("uid: row.uid")}`, `w${id}`)).join("\n")}`),
      check: codes => assert.equal(count(codes, "user_name_sent"), 8),
    },
    {
      // Bad props and reads a 2,000-field output lacks, on every part the node limit allows.
      name: "many bad props", source: page(range(590).map(index => index % 2 ? "<Text bad={1}>a</Text>" : '<Text>{bot.data("a").zz}</Text>').join("\n")),
      context: { data: { a: { output: { type: "object", properties: Object.fromEntries(range(2000).map(index => [`f${index}`, {}])) } } } },
      check: codes => { assert.equal(codes.length, 21); assert.equal(codes.at(-1), "more_problems"); },
    },
    {
      // The review's window_field shape: 19 reads the rows lack, for each of 580 openers, with a 1,000-field schema.
      name: "deep repeats", source: page(`${range(580).map(() => opener()).join("\n")}\n<Window id="w" title="W">{(row) => <Text>${range(19).map(index => `{row.m${index}}`).join("")}</Text>}</Window>`),
      context: { data: { a: { output: rowsOf(["name", ...range(999).map(index => `f${index}`)]) } } },
      check: codes => assert.equal(count(codes, "window_field"), 19),
    },
    {
      // 3,000 missing reads for 400 openers: the first opener fills the report.
      name: "deeper repeats", source: page(`${range(400).map(() => opener()).join("\n")}\n<Window id="w" title="W">{(row) => <Text>${range(3000).map(index => `{row.m${index}}`).join("")}</Text>}</Window>`),
      context: { data: { a: { output: rowsOf(["name"]) } } },
      check: codes => assert.deepEqual(codes, [...range(20).map(() => "window_field"), "more_problems"]),
    },
    {
      // 400 openers with schemas of their own, and 2,000 reads every one of them has.
      name: "many schemas", source: page(`${range(400).map(index => opener(`bot.data("a").p${index}`)).join("\n")}\n<Window id="w" title="W">{(row) => <Text>${range(2000).map(index => `{row.l[${index}]}`).join("")}</Text>}</Window>`),
      context: { data: { a: { output: { type: "object", properties: Object.fromEntries(range(400).map(index => [`p${index}`, rowsOf(["name", "l"])])) } } } },
      check: codes => assert.equal(count(codes, "window_field"), 0),
    },
    {
      // 1,500 data values sent outside a Window against 300 shown users, then one of them.
      name: "many sends", source: page(`${range(300).map(index => `<Stat label="U" value={bot.data("a").u${index}} format="user" />`).join("\n")}
${button(range(1500).map(index => `a${index}: bot.data("a").x${index}`).join(", "))}${button('u: bot.data("a").u7')}`),
      check: codes => assert.equal(count(codes, "user_name_sent"), 1),
    },
  ];
  for (const { name, source, context, check } of cases) {
    assert.ok(source.length <= PAGE_LIMITS.sourceBytes, `${name}: ${source.length} bytes`);
    const { codes, ms } = timedCodes(source, context);
    check(codes);
    assert.ok(ms < 1000, `${name} took ${Math.round(ms)} ms`);
  }
});

test("an ordinary page still reports every problem at once, across openers, Windows and sends", () => {
  const found = problems(page(`<Table of={bot.data("people")} columns={[{ key: "user_id", label: "Member", format: "user" }]} />
<List of={bot.data("people")} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<List of={bot.data("staff")} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<Window id="member" title="Member">{(row) => <Section><Text>{row.nick}</Text><Text>{row.rank}</Text>
<Button action={bot.method("kick")} label="Kick" args={{ member: row.user_id }} />
<Button action={bot.method("ban")} label="Ban" args={{ member: row.user_id, again: row.user_id }} />
</Section>}</Window>
<Text unknown>Words</Text>`), { data: { people: { output: rowsOf(["name", "user_id", "nick"]) }, staff: { output: rowsOf(["name", "user_id", "rank"]) } } });
  assert.deepEqual(found.map(({ code, line }) => [code, line]), [
    ["unknown_prop", 12], ["window_field", 8], ["window_field", 8], ["user_name_sent", 9], ["user_name_sent", 10],
  ]);
  assert.match(found[1]!.message, /reads row\.rank, and the rows of bot\.data\("people"\)/);
  assert.match(found[2]!.message, /reads row\.nick, and the rows of bot\.data\("staff"\)/);
});

test("a page over the node limit stops there and counts every component written", () => {
  const found = problems(page(`<Text unknown>Words</Text>${"<Text>a</Text>".repeat(PAGE_LIMITS.nodes + 50)}<Text unknown>Words</Text>`));
  assert.deepEqual(found.map(item => item.code), ["unknown_prop", "nodes_limit"]);
  assert.match(found[1]!.message, /^the page has 653 components \(at most 600\)/);
});

test("round 2 names suggest working parts at both the import and the use site", () => {
  const names: Record<string, string> = {
    Grid: 'columns={2}', Card: 'columns={3}', Alert: 'tone="warning"', Callout: 'tone="warning"', Notice: 'tone="warning"',
    Countdown: 'format="relative"', Timer: 'format="relative"', Timeline: '<Person time>', Avatar: '<Person',
    Divider: '<Section', Separator: '<Section', Hr: '<Section', Toggle: '<Switch',
    Checkbox: '<Switch', Code: '<Text>', Heading: '<Section title=', Title: '<Section title=',
    H1: '<Section title=', H2: '<Section title=', H3: '<Section title=', H4: '<Section title=', H5: '<Section title=', H6: '<Section title=',
    Link: '<DiscordLink', A: '<DiscordLink',
  };
  for (const [name, example] of Object.entries(names)) for (const source of [
    page(`<${name} />`), `import { Page, ${name} } from "@camel/ui"; export default <Page title="Test"><${name} /></Page>;`,
  ]) {
    const found = problems(source);
    assert.equal(found.length, 1);
    assert.deepEqual([found[0]!.code, found[0]!.part], ["unknown_part", name]);
    assert.ok(found[0]!.message.includes(example), found[0]!.message);
    assert.match(found[0]!.message, /instead/);
    if (name === "Link" || name === "A") assert.match(found[0]!.message, /can't hold web addresses/);
  }
  for (const prop of ["suffix", "units", "postfix", "unitLabel", "unitText"]) {
    const found = problem(page(`<Stat label="Balance" value={1} ${prop}="coins" />`));
    assert.deepEqual([found.code, found.part, found.prop], ["unknown_prop", "Stat", prop]);
    assert.match(found.message, /unit="coins"/);
  }
  for (const prop of ["trend", "delta"]) assert.match(problem(page(`<Stat label="Balance" value={1} ${prop}="Up" />`)).message, /hint="Up this week"/);
  assert.match(problem(page("", 'title="Test" description="About"')).message, /Section description=.*<Text>/);
  for (const prop of ["width", "truncate", "currency"]) {
    const found = problem(page(`<Table of={bot.data("rows")} columns={[{ key: "amount", label: "Amount", ${prop}: "coins" }]} />`));
    assert.deepEqual([found.code, found.part, found.prop], ["column_prop", "Table", "columns"]);
    assert.match(found.message, prop === "currency" ? /unit: "coins"/ : /table sizes itself/);
  }
  for (const [kind, instead] of [["area", "line"], ["pie", "donut"]]) assert.ok(problem(page(`<Chart of={bot.data("rows")} kind="${kind}" x="name" y="amount" />`)).message.includes(`kind="${instead}"`));
  for (const [type, instead] of [["user", "member"], ["colour", "color"]]) assert.ok(problem(fieldPage(type)).message.includes(`type="${instead}"`));
});

test("List columns is a literal 2 or 3 and works with every row control and a Window", () => {
  const body = (columns: string) => `<List of={bot.data("rows")} ${columns}>{(row) => <Text>{row.name}</Text>}</List>`;
  for (const count of [2, 3]) {
    const tree = compiled(page(body(`columns={${count}}`))).tree;
    assert.equal(tree.kit, 3);
    assert.deepEqual(childrenOf(tree.root)[0]!.p!.columns, { lit: count });
    onlyKnownShapes(tree);
  }
  for (const value of ['{0}', '{1}', '{4}', '{2.5}', '"2"', '{true}', '{null}', '{[2]}', '{config.columns}', '{bot.data("stats").columns}']) {
    const found = problem(page(body(`columns=${value}`)));
    assert.equal(found.code, value.includes("config.") || value.includes("bot.data") ? "prop_literal" : "list_columns");
    assert.match(found.message, /columns=\{2\}/);
  }
  assert.equal(problem(page(body("columns"))).code, "list_columns");
  const result = compiled(fixtureText("kit3/list-columns.tsx.txt"));
  assert.equal(result.tree.kit, 3);
  const list = partsOf(result.tree.root).find(part => part.t === "List")!;
  assert.deepEqual(list.p!.columns, { lit: 3 });
  assert.deepEqual(list.p!.limit, { lit: 25 });
  assert.equal(result.tree.data[0]!.args.page && "lit" in result.tree.data[0]!.args.page && result.tree.data[0]!.args.page.lit, 1);
});

test("a single leading not in when writes unless using the original value shapes", () => {
  for (const expression of ['config.hidden', 'bot.data("stats").hidden']) {
    const tree = compiled(page(`<Text when={!${expression}}>Shown</Text>`)).tree;
    assert.equal(tree.kit, 3);
    const props = childrenOf(tree.root)[0]!.p!;
    assert.equal(props.when, undefined);
    assert.deepEqual(props.unless, expression.startsWith("config") ? { config: "hidden" } : { data: 0, path: ["hidden"] });
    onlyKnownShapes(tree);
  }
  const row = compiled(page('<List of={bot.data("rows")}>{(row) => <Button action={bot.method("enter")} label="Enter" when={!row.entered} />}</List>')).tree;
  assert.deepEqual(childrenOf(row.root)[0]!.row!.p!.unless, { row: ["entered"] });
  assert.equal(compiled(page('<Text unless={config.hidden}>Shown</Text>')).tree.kit, 3);
  assert.equal(compiled(page('<Text when={config.visible}>Shown</Text>')).tree.kit, 2);
  for (const expression of ['!!config.hidden', '!(config.hidden)', '(!config.hidden)', '!config.hidden && config.enabled', 'config.hidden === false']) {
    assert.equal(problem(page(`<Text when={${expression}}>Shown</Text>`)).code, "compute", expression);
  }
  assert.equal(problem(page('<Stat label="Hidden" value={!config.hidden} />')).code, "compute");
  for (const props of ['when={config.visible} unless={config.hidden}', 'unless={config.hidden} when={!config.hidden}']) {
    const found = problem(page(`<Text ${props}>Shown</Text>`));
    assert.equal(found.code, "condition_conflict");
    assert.match(found.message, /Pick when or unless/);
  }
});

test("unless has the same placement and Field rules as when", () => {
  for (const condition of ['when={!config.hidden}', 'unless={config.hidden}']) {
    assert.equal(problem(page("", `title="Test" ${condition}`)).code, "when_part");
    assert.equal(problem(page(`<Tabs><Tab title="Tab" ${condition} /></Tabs>`)).code, "when_part");
    assert.equal(problem(page(`<Window id="row" title="Row" ${condition}>{(row) => <Text>{row.name}</Text>}</Window>`)).code, "when_part");
    assert.equal(compiled(fieldPage("text", condition)).ok, true);
    const result = compiled(fieldPage("text", condition, "Button"));
    assert.deepEqual(partsOf(result.tree.root).find(part => part.t === "Field")!.p!.unless, { config: "hidden" });
    assert.equal(problem(fieldPage("text", `${condition} required`, "Button")).code, "hidden_required");
  }
  for (const condition of ['when={!bot.data("stats").hidden}', 'unless={bot.data("stats").hidden}']) assert.equal(problem(fieldPage("text", condition, "Button")).code, "field_when_data");
  for (const condition of ['when={!true}', 'unless={false}', 'unless', 'unless="hidden"']) assert.equal(problem(page(`<Text ${condition}>Shown</Text>`)).code, "when_value");
  const rowField = compiled(page('<List of={bot.data("rows")}>{(row) => <Button action={bot.method("save")} label="Save" confirm="Save these changes?"><Field name="note" label="Note" type="text" when={!row.hidden} /></Button>}</List>')).tree;
  assert.deepEqual(partsOf(rowField.root).find(part => part.t === "Field")!.p!.unless, { row: ["hidden"] });
});

test("duration Fields use whole nonnegative milliseconds and are available to member methods", () => {
  for (const container of ["Form", "Button"] as const) for (const bounds of ["", 'min={0} max={3600000} default={60000}', 'default={config.duration}']) {
    const result = compiled(fieldPage("duration", bounds, container), { methods: { save: { access: "member" } } });
    assert.equal(result.tree.kit, 3);
    assert.equal(result.methodFields[0]!.type, "duration");
    assert.equal(result.methodFields[0]!.multiple, false);
    onlyKnownShapes(result.tree);
  }
  for (const prop of ["min", "max", "default"]) for (const value of [-1, 0.5]) {
    const found = problem(fieldPage("duration", `${prop}={${value}}`));
    assert.deepEqual([found.code, found.part, found.prop], ["duration_value", "Field", prop]);
    assert.match(found.message, /0 or more whole milliseconds/);
  }
  assert.equal(problem(fieldPage("duration", 'default="10m"')).code, "duration_value");
  assert.equal(problem(fieldPage("duration", 'min={1000} max={0}')).code, "duration_bounds");
  assert.equal(problem(fieldPage("duration", 'min={1000} default={0}')).code, "duration_default");
  assert.equal(problem(fieldPage("duration", 'max={1000} default={2000}')).code, "duration_default");
  assert.equal(problem(fieldPage("duration", 'multiple')).code, "field_multiple");
  assert.equal(problem(fieldPage("duration", 'channelTypes={["text"]}')).code, "field_channel_types");
});

test("units are fixed words on Stat, Progress and numeric or progress columns", () => {
  const column = (props: string) => page(`<Table of={bot.data("rows")} columns={[{ key: "points", label: "Points", ${props} }]} />`);
  for (const unit of ['XP', '/ 5', 'x'.repeat(16)]) for (const part of ["Stat", "Progress"]) {
    const tree = compiled(page(`<${part} label="Points" value={10} unit="${unit}" />`)).tree;
    assert.equal(tree.kit, 3);
    assert.deepEqual(childrenOf(tree.root)[0]!.p!.unit, { lit: unit });
    onlyKnownShapes(tree);
  }
  for (const format of ["number", "percent"]) {
    assert.equal(compiled(column(`format: "${format}", unit: "XP"`)).tree.kit, 3);
    assert.equal(compiled(page(`<Stat label="Points" value={10} format="${format}" unit="XP" />`)).tree.kit, 3);
  }
  assert.equal(compiled(column('unit: "XP"')).tree.kit, 3);
  assert.equal(compiled(column('progress: "goal", unit: "XP"')).tree.kit, 3);
  for (const value of ['""', '" "', '"12345678901234567"', 'true', '1', 'null', '[]']) {
    for (const part of ["Stat", "Progress"]) assert.equal(problem(page(`<${part} label="Points" value={10} unit={${value}} />`)).code, "unit_words");
    assert.equal(problem(column(`unit: ${value}`)).code, "unit_words");
  }
  for (const part of ["Stat", "Progress"]) {
    assert.equal(problem(page(`<${part} label="Points" value={10} unit />`)).code, "prop_value");
    assert.equal(compiled(page(`<${part} label="Points" value={10} unit={config.unit} />`)).tree.kit, 4);
    for (const format of ["duration", "date", "datetime", "relative", "user"]) {
      const found = problem(page(`<${part} label="Points" value={10} format="${format}" unit="XP" />`));
      assert.deepEqual([found.code, found.part, found.prop], ["unit_format", part, "unit"]);
      assert.equal(problem(column(`format: "${format}", unit: "XP"`)).code, "unit_format");
    }
  }
  for (const kind of ["avatar", "tag", "channel", "message"]) assert.equal(problem(column(`${kind}: "field", unit: "XP"`)).code, "column_unit");
});

test("a Table has 4 progress columns at most, and other columns as many as before", () => {
  const table = (columns: string[]) => page(`<Table of={bot.data("rows")} columns={[${columns.join(", ")}]} />`);
  const bar = (i: number) => `{ key: "points${i}", label: "Goal ${i}", progress: "goal${i}" }`;
  const plain = (i: number) => `{ key: "wins${i}", label: "Wins ${i}" }`;
  const four = compiled(table([0, 1, 2, 3].map(bar)));
  assert.equal(four.tree.kit, 3);
  onlyKnownShapes(four.tree);
  // Plain columns beside them don't count, nor do kit 1 and 2 columns in a Table with no bars.
  assert.ok(compiled(table([...[0, 1, 2, 3].map(bar), ...Array.from({ length: 30 }, (_, i) => plain(i))])).ok);
  assert.ok(compiled(table(Array.from({ length: 60 }, (_, i) => i % 2 ? plain(i) : `{ key: "name${i}", label: "Who", avatar: "face" }`))).ok);
  const found = problem(table([0, 1, 2, 3, 4].map(bar)));
  assert.deepEqual([found.code, found.part, found.prop], ["progress_columns", "Table", "columns"]);
  assert.equal(found.message, 'a Table has 4 progress columns at most, not 5. Show the others as numbers, like { key: "wins", label: "Wins", unit: "wins" }, or put them in a second Table.');
  // The same key in each column is still one bar a column.
  assert.equal(problem(table(Array.from({ length: 400 }, () => `{ key: "a", label: "", progress: "b" }`))).code, "progress_columns");
});

test("unchecked output warns once per data item and names at most five fields", () => {
  const source = page(`${["a", "b", "c", "d", "e", "f", "a"].map(field => `<Text>{bot.data("stats").${field}}</Text>`).join("")}
    <List of={bot.data("stats").rows}>{(row) => <Text>{row.name}</Text>}</List>
    <Table of={bot.data("people")} columns={[{ key: "name", label: "Name", avatar: "avatar" }]} />
    <Chart of={bot.data("people")} kind="bar" x="name" y="points" />
    <List of={bot.data("people")}>{(row) => <Text>{row.detail}</Text>}</List>`);
  const plain = compiled(source);
  const checked = compiled(source, { data: { stats: {}, people: {} } });
  assert.deepEqual(checked.tree, plain.tree);
  assert.equal(checked.warnings.length, 2);
  const stats = checked.warnings[0]!;
  assert.equal(stats.code, "unchecked_output");
  for (const field of ["a", "b", "c", "d", "e"]) assert.ok(stats.message.includes(`"${field}"`));
  assert.ok(!stats.message.includes('"f"'));
  const people = checked.warnings[1]!;
  for (const field of ["*.name", "*.avatar", "*.points", "*.detail"]) assert.ok(people.message.includes(`"${field}"`), people.message);
  assert.equal(compiled(page('<Text>{bot.data("stats", { id: 1 }).a}</Text><Text>{bot.data("stats", { id: 2 }).b}</Text>'), {
    data: { stats: { input: { type: "object", properties: { id: { type: "integer" } } } } },
  }).warnings.length, 1);
});


test("fetches, Windows and Settings report independent problems", () => {
  const source = page(`<Text>{bot.data("a", { extra: 1 }).name}</Text><Text>{bot.data("b", { extra: 1 }).name}</Text>
    <List of={bot.data("rows")} opens="details">{(row) => <Text>{row.name}</Text>}</List>
    <Window id="details" title="Details">{(row) => <Section><Text>{row.missing}</Text><Text>{row.other}</Text></Section>}</Window>
    <Settings /><Settings /><Settings />`);
  const found = problems(source, { data: { a: {}, b: {}, rows: { output: { type: "array", items: { type: "object", properties: { name: {} } } } } } });
  assert.deepEqual(found.map(item => item.code), ["data_input", "data_input", "duplicate_settings", "duplicate_settings", "window_field", "window_field"]);
});


test("bad fetch args skip a part's children and keep the existing warnings", () => {
  const result = compilePage("ui/index.tsx", page(`<List of={bot.data("rows", { extra: 1 })}>{(row) => <Unknown />}</List><Progress />`), { data: { rows: {} } });
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("expected problems");
  assert.deepEqual(result.problems.map(item => item.code), ["data_input", "required_prop"]);
  assert.equal(result.warnings.filter(item => item.code === "unchecked_output").length, 1);
  const root = problems('import { Section } from "@camel/ui"; export default <Section><Unknown /></Section>;');
  assert.deepEqual(root.map(item => item.code), ["page_root"]);
});

test("the sentence check distinguishes code tokens from lowercase prose", () => {
  for (const message of [
    'a message can start lowercase. Write a value.',
    'Read the row. row is the row that was pressed.',
    'Use a value. row.field is allowed. bot.data("x") is allowed. config.KEY is allowed. ui.data is allowed.',
    'Use a value. item.field is allowed. render() is code. format="number" is code. <Tag> is a component.',
  ]) assert.deepEqual(lowercaseSentenceStarts(message), [], message);
  for (const punctuation of [".", "?", "!"]) {
    for (const word of ["it", "text", "import", "rowboat", "don't"]) {
      assert.deepEqual(lowercaseSentenceStarts(`First${punctuation} ${word} goes here.`), [word]);
      assert.deepEqual(lowercaseSentenceStarts(`First${punctuation} ${word}.`), [word]);
    }
  }
});

test("every compiler problem and warning starts later sentences with capitals or code", () => {
  assert.ok(diagnostics.length > 0);
  assert.ok(diagnostics.some(record => record.code === "unchecked_output"), "warnings must be collected too");
  for (const record of diagnostics) {
    assert.deepEqual(lowercaseSentenceStarts(record.message), [], `${record.code}: ${record.message}`);
  }
});
