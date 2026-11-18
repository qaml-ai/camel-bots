import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePages } from "../src/api/pages.ts";
import { previewPage } from "../src/api/preview-ui.ts";
import type { BotManifest, JsonSchema } from "../src/types.ts";

test("browserless page evidence prunes config metadata and never dispatches steps as methods", async () => {
  const manifest = { config: { secret: { type: "text" as const, label: "Secret", default: "hidden" } }, ui: {
    data: { private: { access: "owner" as const, input: { type: "object" as const } }, rows: { access: "member" as const, input: { type: "object" as const } } },
    methods: { save: { access: "owner" as const, input: { type: "object" as const } } },
  } };
  const compiled = compilePages({ "ui/index.tsx": `import { Page, Text, List, Button, bot, config } from "@camel/ui";
    export default (<Page title="Dashboard" access="member"><Text>{config.secret}{bot.data("private")}</Text><List of={bot.data("rows")}>{(row) => <Text>{row.name}</Text>}</List><Button label="Save" action={bot.method("save")}/></Page>);` }, manifest);
  assert.deepEqual(compiled.problems, []);
  const events: unknown[] = [];
  const result = await previewPage({ as: "member", steps: [{ type: "click", label: "Save" }, { type: "type", label: "Name", text: "test" }, { type: "assert", text: "Row 1" }] }, {
    ...compiled, manifest, config: { secret: "hidden" }, guild: { id: "100000000000000001", name: "Preview" },
  }, "bot", { id: "200000000000000001", name: "Member" }, async event => {
    events.push(event);
    assert.equal(event.op, "data");
    assert.equal(event.name, "rows");
    assert.equal(event.call.rights, "member");
    assert.equal(event.call.preview, true);
    return { ok: true, result: [{ name: "Row 1" }], wallMs: 0, logs: [] };
  });
  assert.equal(events.length, 1);
  assert.equal(result.callErrors.length, 1);
  assert.equal(result.stepErrors.length, 1);
  assert.equal(result.assertions[0].passed, true);
  assert.doesNotMatch(JSON.stringify(result), /private|secret|hidden|"save"/);
  assert.match(result.outline, /List: 1 rows/);
  const unavailable = await previewPage({ page: "missing" }, { ...compiled, manifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } }, "bot", { id: "200000000000000001", name: "Owner" }, async () => { throw new Error("must not run"); });
  assert.equal(unavailable.tree, null);
  assert.deepEqual(unavailable.data, []);
});

test("with no page named, the preview shows the first page of the list: the one a person's tab opens", async () => {
  const page = (title: string, attributes = `access="member"`) =>
    `import { Page, Text } from "@camel/ui";\nexport default (<Page title="${title}" ${attributes}><Text>${title}</Text></Page>);`;
  const shown = async (files: Record<string, string>, input: { page?: string; as?: "owner" | "member" } = {}) => {
    const compiled = compilePages(files, {});
    assert.deepEqual(compiled.problems, []);
    // A stored version can still be in path order. Preview applies the same ordering as the page routes.
    const pages = [...compiled.pages].sort((a, b) => a.id.localeCompare(b.id));
    const result = await previewPage(input, { ...compiled, pages, manifest: {}, config: {}, guild: { id: "100000000000000001", name: "Preview" } },
      "bot", { id: "200000000000000001", name: "Owner" }, async () => { throw new Error("must not run"); });
    return { page: result.tree?.id ?? null, pages: result.pages };
  };
  // Cases asks to be before index, so a tab opens Cases, and so does the preview: not index.
  const ordered = { "ui/index.tsx": page("Home", `access="member" order={20}`), "ui/cases.tsx": page("Cases", `access="member" order={10}`) };
  assert.deepEqual(await shown(ordered), { page: "cases", pages: ["cases", "index"] });
  // A page that is named is that page.
  assert.deepEqual(await shown(ordered, { page: "index" }), { page: "index", pages: ["cases", "index"] });
  // index with no order is the first of the list, before a page whose path sorts before it.
  assert.deepEqual(await shown({ "ui/about.tsx": page("About"), "ui/index.tsx": page("Home") }), { page: "index", pages: ["index", "about"] });
  // With no index, the first by path.
  assert.deepEqual(await shown({ "ui/stats.tsx": page("Stats"), "ui/cases.tsx": page("Cases") }), { page: "cases", pages: ["cases", "stats"] });
  // The list is the one this person gets: a member has no index here, and their tab opens Stats.
  const forOwner = { "ui/index.tsx": page("Home", `access="owner"`), "ui/stats.tsx": page("Stats") };
  assert.deepEqual(await shown(forOwner, { as: "member" }), { page: "stats", pages: ["stats"] });
  assert.deepEqual(await shown(forOwner, { as: "owner" }), { page: "index", pages: ["index", "stats"] });
});

// A page with a Window: two lists open it, and its fetch takes the row that was pressed.
const sends: JsonSchema = { type: "object", properties: { q: { type: "string" }, view: { type: "string" }, page: { type: "integer" }, limit: { type: "integer" }, user: { type: "string" } } };
const windowManifest: BotManifest = { ui: {
  data: { people: { access: "guildAdmin", input: sends }, flagged: { access: "guildAdmin", input: sends }, person: { access: "guildAdmin", input: sends } },
  methods: {},
} };
const windowPage = `import { Page, Tabs, Tab, Section, Text, List, Table, Person, Stat, Window, bot } from "@camel/ui";
export default (<Page title="Moderation" access="guildAdmin">
<Tabs>
<Tab title="People"><List of={bot.data("people")} opens="member">{(row) => <Text>{row.name}</Text>}</List></Tab>
<Tab title="Flagged"><Table of={bot.data("flagged").rows} paged search="Find a member" filters={[{ name: "view", label: "Show", choices: [{ value: "open", label: "Open" }, { value: "all", label: "All" }] }]} opens="member" columns={[{ key: "name", label: "Name" }]} /></Tab>
</Tabs>
<Window id="member" title="Member">{(row) => (<Section><Person name={row.name} detail={row.tag} /><Stat label="Strikes" value={bot.data("person", { user: row.user_id }).strikes} /></Section>)}</Window>
<Window id="spare" title="Spare">{(row) => <Stat label="Notes" value={bot.data("person", { user: row.user_id }).notes} />}</Window>
</Page>);`;

const FLO = [{ name: "Flo", user_id: "3" }];
async function previewWindows(people: unknown[], flagged: unknown[] = FLO, as: "owner" | "member" = "owner") {
  const compiled = compilePages({ "ui/index.tsx": windowPage }, windowManifest);
  assert.deepEqual(compiled.problems, []);
  const events: Array<{ name: string; args: unknown }> = [];
  const result = await previewPage({ as }, { ...compiled, manifest: windowManifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } },
    "bot", { id: "200000000000000001", name: "Owner" }, async event => {
      events.push({ name: event.name, args: event.args });
      if (event.name === "people") return { ok: true, result: people, wallMs: 0, logs: [] };
      if (event.name === "flagged") return { ok: true, result: { rows: flagged, total: flagged.length }, wallMs: 0, logs: [] };
      return { ok: true, result: { strikes: 2 }, wallMs: 0, logs: [] };
    });
  return { result, events };
}

test("a Window's fetch is run with the first row of the first list that opens it and has a row", async () => {
  const { result, events } = await previewWindows([{ name: "Ada", tag: "ada#1", user_id: "1" }, { name: "Bo", tag: "bo#2", user_id: "2" }]);
  // The page's own fetches first, then the Window's with Ada's row: the first row of People, the first list that opens
  // it. Flagged has a row too, and it is not the one pressed.
  assert.deepEqual(events, [
    { name: "people", args: {} },
    { name: "flagged", args: { view: "open", page: 1, limit: 25 } },
    { name: "person", args: { user: "1" } },
  ]);
  // One entry per fetch, in the tree's order, so the tree's data indexes still point at them.
  assert.deepEqual(result.data.map(entry => entry.name), result.tree!.data.map(fetch => fetch.name));
  assert.deepEqual(result.data[2], { name: "person", args: { user: "1" }, value: { strikes: 2 } });
  // A Window no list opens can't be shown: its fetch is listed, and not run.
  assert.equal(result.data[3]!.note, "not run: no list opens its Window");
  assert.equal("value" in result.data[3]!, false);
  assert.deepEqual(result.dataErrors, []);
  assert.equal(result.outline, [
    "Page: Moderation",
    "  Tabs",
    "    Tab: People",
    "      List: 2 rows | opens: member",
    "        Text: Ada",
    "        Text: Bo",
    "    Tab: Flagged",
    "      Table: 1 rows | paged | search | filters: view | opens: member",
    "Window: Member | opened by: People, Flagged",
    "  Section",
    "    Person: Ada | ada#1",
    "    Stat: Strikes | 2",
    "Window: Spare | opened by: nothing",
    "  Stat: Notes",
  ].join("\n"));
});

test("when the first list that opens a Window is empty, the next list that has a row opens it", async () => {
  // People, the first list that opens the Window, has no rows. Flagged, the second, has Flo: her row is the one pressed.
  const { result, events } = await previewWindows([]);
  assert.deepEqual(events, [
    { name: "people", args: {} },
    { name: "flagged", args: { view: "open", page: 1, limit: 25 } },
    { name: "person", args: { user: "3" } },
  ]);
  assert.deepEqual(result.data[2], { name: "person", args: { user: "3" }, value: { strikes: 2 } });
  assert.equal("note" in result.data[2]!, false);
  // The Window no list opens is still listed as that, not as empty.
  assert.equal(result.data[3]!.note, "not run: no list opens its Window");
  assert.deepEqual(result.dataErrors, []);
  // The outline shows the Window for the same row.
  assert.equal(result.outline, [
    "Page: Moderation",
    "  Tabs",
    "    Tab: People",
    "      List: 0 rows | opens: member",
    "    Tab: Flagged",
    "      Table: 1 rows | paged | search | filters: view | opens: member",
    "Window: Member | opened by: People, Flagged",
    "  Section",
    "    Person: Flo",
    "    Stat: Strikes | 2",
    "Window: Spare | opened by: nothing",
    "  Stat: Notes",
  ].join("\n"));
});

test("a Window's fetch is listed as not run only when every list that opens it has no rows", async () => {
  const { result, events } = await previewWindows([], []);
  assert.deepEqual(events.map(event => event.name), ["people", "flagged"]);
  assert.equal(result.data[2]!.name, "person");
  assert.equal(result.data[2]!.note, "not run: no rows to open");
  assert.equal("value" in result.data[2]!, false);
  assert.equal("error" in result.data[2]!, false);
  assert.deepEqual(result.dataErrors, []);
  // With no row, the Window's parts are listed with nothing in them.
  assert.match(result.outline, /Window: Member \| opened by: People, Flagged\n {2}Section\n {4}Person\n {4}Stat: Strikes\n/);
  // A first list whose rows did not come (its handler failed) is passed over like an empty one.
  const compiled = compilePages({ "ui/index.tsx": windowPage }, windowManifest);
  const ran: unknown[] = [];
  const failed = await previewPage({ as: "owner" }, { ...compiled, manifest: windowManifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } },
    "bot", { id: "200000000000000001", name: "Owner" }, async event => {
      if (event.name === "people") return { ok: false, error: "people broke", wallMs: 0, logs: [] };
      if (event.name === "person") ran.push(event.args);
      return { ok: true, result: event.name === "flagged" ? { rows: FLO, total: 1 } : { strikes: 2 }, wallMs: 0, logs: [] };
    });
  assert.deepEqual(failed.dataErrors, [{ name: "people", message: "people broke" }]);
  assert.deepEqual(ran, [{ user: "3" }]);
});

test("a member sees no Window whose data is for admins, and none of its fetches run", async () => {
  // Every part of both Windows reads admin data here, so nothing of them is left for a member.
  const source = windowPage.replace('access="guildAdmin"', 'access="member"').replace("<Tabs>", "<Text>Welcome</Text>\n<Tabs>")
    .replace("<Person name={row.name} detail={row.tag} />", "");
  assert.notEqual(source, windowPage);
  const compiled = compilePages({ "ui/index.tsx": source }, windowManifest);
  assert.deepEqual(compiled.problems, []);
  const build = { ...compiled, manifest: windowManifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } };
  const result = await previewPage({ as: "member" }, build, "bot", { id: "200000000000000001", name: "Member" }, async () => { throw new Error("must not run"); });
  assert.deepEqual(result.data, []);
  assert.equal(result.outline, "Page: Moderation\n  Text: Welcome");
  assert.doesNotMatch(JSON.stringify(result), /Window|people|flagged|person/);
  // The owner of the same page gets both Windows.
  const owner = await previewPage({ as: "owner" }, build, "bot", { id: "200000000000000001", name: "Owner" }, async () => ({ ok: true, result: [], wallMs: 0, logs: [] }));
  assert.match(owner.outline, /Window: Member \| opened by: People, Flagged/);
  assert.match(owner.outline, /Window: Spare \| opened by: nothing/);
});

test("preview runs page, outer Window and inner Window fetches in three passes", async () => {
  const source = `import { Page, Section, Text, List, Window, bot } from "@camel/ui";
export default <Page title="Panels">
  <Window id="category" title="Category">{(c) => <Section><Text title>{c.name}</Text><Text>{bot.data("category", { id: c.id }).detail}</Text></Section>}</Window>
  <Window id="panel" title="Panel">{(row) => <List of={bot.data("categories", { panel: row.id })} opens="category">{(c) => <Text>{c.name}</Text>}</List>}</Window>
  <List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>
</Page>;`;
  const manifest: BotManifest = { ui: { data: { panels: { access: "owner", input: { type: "object" } }, categories: { access: "owner", input: { type: "object" } }, category: { access: "owner", input: { type: "object" } } }, methods: {} } };
  const compiled = compilePages({ "ui/index.tsx": source }, manifest);
  assert.deepEqual(compiled.problems, []);
  for (const empty of ["", "panels", "categories"]) {
    const events: Array<{ name: string; args: unknown }> = [];
    const result = await previewPage({}, { ...compiled, manifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } }, "bot", { id: "200000000000000001", name: "Owner" }, async event => {
      events.push({ name: event.name, args: event.args });
      return { ok: true, result: event.name === empty ? [] : event.name === "panels" ? [{ id: "p1", name: "Help" }] : event.name === "categories" ? [{ id: "c1", name: "Support" }] : { detail: "The category details" }, wallMs: 0, logs: [] };
    });
    const expected = [{ name: "panels", args: {} }, { name: "categories", args: { panel: "p1" } }, { name: "category", args: { id: "c1" } }];
    assert.deepEqual(events, expected.slice(0, empty === "panels" ? 1 : empty === "categories" ? 2 : 3));
    assert.deepEqual(result.data.map(entry => entry.name), ["category", "categories", "panels"]);
    assert.match(result.outline, /Window: Category \| opened by: categories in Panel/);
    if (empty) assert.equal(result.data[0]!.note, "not run: no rows to open");
    else {
      assert.match(result.outline, /Text: The category details/);
      assert.deepEqual(result.data[0]!.args, { id: "c1" });
    }
    assert.deepEqual(result.dataErrors, []);
  }
});

test("preview fetches shared page data once and defers Window-only data even without row args", async () => {
  const source = `import { Page, Section, Text, List, Window, bot } from "@camel/ui";
export default <Page title="Panels">
  <List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>
  <Window id="panel" title="Panel">{(row) => <Section><Text title>{row.name}</Text><List of={bot.data("panels")} opens="detail">{(c) => <Text>{c.name}</Text>}</List></Section>}</Window>
  <Window id="detail" title="Detail">{(c) => <Text>{bot.data("details").text}</Text>}</Window>
</Page>;`;
  const manifest: BotManifest = { ui: { data: { panels: { access: "owner", input: { type: "object" } }, details: { access: "owner", input: { type: "object" } } }, methods: {} } };
  const compiled = compilePages({ "ui/index.tsx": source }, manifest);
  assert.deepEqual(compiled.problems, []);
  for (const empty of [false, true]) {
    const events: string[] = [];
    const result = await previewPage({}, { ...compiled, manifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } }, "bot", { id: "200000000000000001", name: "Owner" }, async event => {
      events.push(event.name);
      return { ok: true, result: event.name === "panels" ? empty ? [] : [{ id: "p1", name: "Panel" }] : { text: "Details" }, wallMs: 0, logs: [] };
    });
    assert.deepEqual(events, empty ? ["panels"] : ["panels", "details"]);
    if (empty) assert.equal(result.data[1]!.note, "not run: no rows to open");
    else assert.match(result.outline, /Text: Details/);
  }
});

test("Modal fetches and outlines follow Message, including live Form defaults and Window rows", async () => {
  const input: JsonSchema = {type:"object",properties:{text:{type:"string"},id:{type:"string"}}};
  const manifest: BotManifest = {ui:{data:{rows:{access:"owner",input},dialog:{access:"owner",input}},methods:{save:{access:"owner",input}}}};
  const source = `import {Page,Section,Text,List,Window,Form,Field,Modal,bot} from "@camel/ui";
    export default <Page title="Forms"><Modal of={bot.data("dialog")} /><Text>{bot.data("dialog").help}</Text>
    <Form action={bot.method("save")}><Field name="text" label="Text" type="text" default="Hello" /><Modal of={bot.data("dialog")} live /></Form>
    <List of={bot.data("rows")} opens="edit">{(row)=><Text>{row.name}</Text>}</List>
    <Window id="edit" title="Edit">{(row)=><Section><Modal of={bot.data("dialog",{id:row.id})} /><Text>{bot.data("dialog",{id:row.id}).help}</Text></Section>}</Window></Page>;`;
  const compiled = compilePages({"ui/index.tsx":source},manifest);
  assert.deepEqual(compiled.problems, []);
  const events: Array<{name:string;args:unknown}> = [];
  const result = await previewPage({}, {pages:compiled.pages,manifest,config:{},guild:{id:"100000000000000001",name:"Server"}}, "bot", {id:"200000000000000001",name:"Owner"}, async event => {
    events.push({name:event.name,args:event.args});
    return {ok:true,result:event.name === "rows" ? [{id:"first",name:"First"}] : {title:"<@300000000000000001>",components:[]},logs:[],wallMs:0};
  });
  assert.deepEqual(events, [{name:"dialog",args:{}},{name:"dialog",args:{text:"Hello"}},{name:"rows",args:{}},{name:"dialog",args:{id:"first"}}]);
  assert.equal(result.outline.match(/Modal/g)?.length,3);
  assert.doesNotMatch(result.outline, /300000000000000001/);
  assert.deepEqual(result.dataErrors, []);
});

test("a live preview in a Window Form keeps its own row arg when the Form uses the same name", async () => {
  const source = `import { Page, Text, List, Window, Form, Field, Message, bot } from "@camel/ui";
export default <Page title="Panels">
  <List of={bot.data("panels")} opens="panel">{(row) => <Text>{row.name}</Text>}</List>
  <Window id="panel" title="Panel">{(row) => (
    <Form action={bot.method("save")} args={{ id: row.id }}>
      <Field name="text" label="Text" type="text" default="Hello" />
      <Message live of={bot.data("preview", { id: row.id })} />
    </Form>
  )}</Window>
</Page>;`;
  const manifest: BotManifest = { ui: { data: { panels: { access: "owner", input: { type: "object" } }, preview: { access: "owner", input: { type: "object" } } }, methods: { save: { access: "owner", input: { type: "object" } } } } };
  const compiled = compilePages({ "ui/index.tsx": source }, manifest);
  assert.deepEqual(compiled.problems, []);
  const events: Array<{ name: string; args: unknown }> = [];
  await previewPage({}, { ...compiled, manifest, config: {}, guild: { id: "100000000000000001", name: "Preview" } }, "bot", { id: "200000000000000001", name: "Owner" }, async event => {
    events.push({ name: event.name, args: event.args });
    return { ok: true, result: event.name === "panels" ? [{ id: "p1", name: "Help" }] : { content: "Hi" }, wallMs: 0, logs: [] };
  });
  assert.deepEqual(events.find(event => event.name === "preview")?.args, { id: "p1", text: "Hello" });
});
