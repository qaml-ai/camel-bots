// The shared page tree (docs/design/pages.md §1, §3–§4): its version, the resolver that fills values at render time,
// and the pruning that removes what a viewer's access doesn't allow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compilePage, type PageContext } from "../src/shared/pages/compile.ts";
import {
  mayAccess, PAGE_KIT, PAGE_LIMITS, PAGE_MISSING_TEXT, PAGE_TREE_VERSION, prunePage, resolvePath, resolveProp, resolveProps, resolveValue,
  type PageNode, type PageNodeType, type PageTree, type PageValue,
} from "../src/shared/pages/tree.ts";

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

const TICKETS = `import { Page, Section, Stat, Button, Form, Field, Settings, bot } from "@camel/ui";

export default (
  <Page title="Tickets" access="guildAdmin">
    <Section columns={1}>
      <Stat label="Open" value={bot.data("stats").open} />
    </Section>
    <Button action={bot.method("close")} label="Close" />
    <Form action={bot.method("close")}><Field name="reason" label="Reason" type="text" /></Form>
    <Settings />
  </Page>
);
`;

const CONTEXT: PageContext = {
  config: ["weekStart"],
  data: { week: { access: "member" }, top: { access: "member", input: { type: "object", properties: { limit: { type: "integer" } } } }, stats: { access: "guildAdmin" } },
  methods: { resetWeek: { access: "guildAdmin" }, close: { access: "guildAdmin" } },
};

const tree = (source: string, context: PageContext = CONTEXT, path = "ui/index.tsx"): PageTree => {
  const result = compilePage(path, source, context);
  if (!result.ok) throw new Error(JSON.stringify(result.problems));
  return result.tree;
};
const node = (body: string): PageTree => tree(`import { Page, Section, Text, Stat, Table, Button, Form, Field, Settings, Progress, Message, bot, config } from "@camel/ui";
export default (<Page title="t" access="member"><Section>${body}</Section></Page>);`, {});
const children = (page: PageTree | null): PageNode[] => (page?.root.c as PageNode[]) ?? [];
const child = (page: PageTree | null, index = 0): PageNode => children(page)[index]!;
/** The contents of `node()` pages' Section. */
const inside = (page: PageTree | null): PageNode[] => (child(page).c as PageNode[] | undefined) ?? [];
/** Children as components (a Text's children can be values, which these pages' containers never hold). */
const nodes = (list: readonly (PageNode | PageValue)[] | undefined): PageNode[] => (list ?? []) as PageNode[];

test("a tree says which version it is", () => {
  assert.equal(PAGE_TREE_VERSION, 1);
  assert.equal(tree(LEADERBOARD).v, 1);
});

test("values resolve from settings, data results, and the row", () => {
  assert.equal(resolveValue({ lit: "x" }, {}), "x");
  assert.equal(resolveValue({ lit: null }, {}), null);
  assert.equal(resolveValue({ config: "weekStart" }, { config: { weekStart: "mon" } }), "mon");
  assert.equal(resolveValue({ config: "weekStart" }, {}), undefined);
  const at = { data: [{ players: 3, days: [{ day: "mon", points: 5 }, { day: "tue", points: 2 }] }] };
  assert.equal(resolveValue({ data: 0, path: ["players"] }, at), 3);
  assert.equal(resolveValue({ data: 0, path: ["days", 1, "points"] }, at), 2);
  assert.equal(resolveValue({ data: 1, path: [] }, at), undefined);
  assert.equal(resolveValue({ row: ["user", "name"] }, { row: { user: { name: "Alex" } } }), "Alex");
  assert.equal(resolveValue({ row: [] }, { row: "just the row" }), "just the row");
  // A field that isn't there is undefined, which the renderer shows as "—".
  assert.equal(resolveValue({ data: 0, path: ["rank"] }, at), undefined);
  assert.equal(PAGE_MISSING_TEXT, "—");
});

test("the kit is 4 and the tree's version is still 1", () => {
  assert.equal(PAGE_KIT, 4);
  assert.equal(PAGE_TREE_VERSION, 1);
  // A page that uses nothing from kit 2 says nothing about a kit or an order.
  const page = tree(LEADERBOARD);
  assert.equal("kit" in page, false);
  assert.equal("order" in page, false);
});

test("kit 2's limits", () => {
  assert.deepEqual(
    {
      windows: PAGE_LIMITS.windows, windowFields: PAGE_LIMITS.windowFields, filters: PAGE_LIMITS.filters, filterChoices: PAGE_LIMITS.filterChoices,
      searchCharacters: PAGE_LIMITS.searchCharacters, refusalCharacters: PAGE_LIMITS.refusalCharacters, pageRows: PAGE_LIMITS.pageRows,
    },
    { windows: 8, windowFields: 8, filters: 4, filterChoices: 25, searchCharacters: 100, refusalCharacters: 200, pageRows: 25 },
  );
  // The ones from before are what they were.
  assert.deepEqual(
    { nodes: PAGE_LIMITS.nodes, depth: PAGE_LIMITS.depth, fetches: PAGE_LIMITS.fetches, pages: PAGE_LIMITS.pages, rows: PAGE_LIMITS.rows, rowsDefault: PAGE_LIMITS.rowsDefault },
    { nodes: 600, depth: 24, fetches: 30, pages: 10, rows: 200, rowsDefault: 50 },
  );
});

test("a value shape this build does not know is a missing value, not a throw", () => {
  const at = { data: [{ a: 1 }], config: { k: "v" }, row: { name: "Alex" } };
  for (const strange of [{ soon: ["a"] }, {}, { input: "q" }, { data: 0 }, { row: "name" }, { path: ["a"] }, null, "text", 3, undefined]) {
    assert.equal(resolveValue(strange as unknown as PageValue, at), undefined, JSON.stringify(strange));
  }
  for (const strange of [{ soon: ["a"] }, {}, { input: "q" }, { data: 0 }, { row: "name" }]) {
    assert.equal(resolveProp(strange as unknown as PageValue, at), undefined, JSON.stringify(strange));
  }
  // A node that carries one resolves its other props as before.
  const strange: PageNode = { t: "Text", p: { tone: { lit: "muted" }, later: { soon: 1 } as unknown as PageValue } };
  assert.deepEqual(resolveProps(strange, at), { tone: "muted", later: undefined });
  // And an args map with one keeps its other arguments.
  assert.deepEqual(resolveProp({ args: { id: { row: ["name"] }, later: { soon: 1 } as unknown as PageValue } }, at), { id: "Alex", later: undefined });
});

test("a tree can hold kit 2's parts, its kit and its order, and pruning keeps all three", () => {
  const names: PageNodeType[] = ["Person", "Tag", "DiscordLink", "Window"];
  const page: PageTree = {
    v: 1, id: "people", title: { lit: "People" }, access: "member", refresh: "live",
    data: [{ name: "people", args: {} }], methods: [], configKeys: [], sourceHash: "0",
    root: {
      t: "Page", p: { title: { lit: "People" } },
      c: [
        {
          t: "List", p: { of: { data: 0, path: [] }, opens: { lit: "member" } },
          row: {
            t: "Section", c: [
              { t: "Person", p: { name: { row: ["name"] }, avatar: { row: ["avatar"] } } },
              { t: "Tag", p: { text: { row: ["status"] }, tone: { row: ["tone"] } } },
              { t: "DiscordLink", p: { channel: { row: ["channel_id"] }, label: { lit: "Open the channel" } } },
            ],
          },
        },
        { t: "Window", p: { id: { lit: "member" }, title: { lit: "Member" } }, row: { t: "Section", c: [{ t: "Person", p: { name: { row: ["name"] } } }] } },
      ],
    },
    kit: 2, order: 10,
  };
  const seen = new Set<string>();
  const walk = (at: PageNode): void => {
    seen.add(at.t);
    for (const entry of at.c ?? []) if ("t" in entry) walk(entry);
    if (at.row) walk(at.row);
  };
  walk(page.root);
  for (const name of names) assert.ok(seen.has(name), name);
  const member = prunePage(page, "member", { data: { people: "member" } })!;
  assert.equal(member.kit, 2);
  assert.equal(member.order, 10);
  assert.deepEqual(member.root, page.root);
  // The tree's keys come out in the order they went in, so what a tab gets is what was stored.
  assert.deepEqual(Object.keys(member), Object.keys(page));
});

test("a resolved path only reads own fields", () => {
  assert.equal(resolvePath({ a: { b: 1 } }, ["a", "b"]), 1);
  assert.equal(resolvePath([1, 2], [1]), 2);
  assert.equal(resolvePath([1, 2], [2]), undefined);
  assert.equal(resolvePath({}, ["constructor"]), undefined);
  assert.equal(resolvePath({ __proto__: { x: 1 } }, ["x"]), undefined);
  assert.equal(resolvePath("text", ["length"]), undefined);
  assert.equal(resolvePath(null, ["a"]), undefined);
});

test("props and args resolve together", () => {
  const page = tree(`import { Page, Button, bot, config } from "@camel/ui";
export default (<Page title={config.weekStart}><Button action={bot.method("resetWeek")} label="Reset" args={{ team: "a", day: config.weekStart, limit: 5 }} /></Page>);`);
  const button = child(page);
  assert.deepEqual(resolveProps(button, { config: { weekStart: "mon" } }), {
    action: "resetWeek", label: "Reset", args: { team: "a", day: "mon", limit: 5 },
  });
  assert.deepEqual(resolveProp(button.p!.args!, { config: { weekStart: "sun" } }), { team: "a", day: "sun", limit: 5 });
});

test("access levels nest: owner sees more than guildAdmin, and guildAdmin more than member", () => {
  assert.equal(mayAccess("owner", "owner"), true);
  assert.equal(mayAccess("owner", "guildAdmin"), true);
  assert.equal(mayAccess("owner", "member"), true);
  assert.equal(mayAccess("guildAdmin", "owner"), false);
  assert.equal(mayAccess("guildAdmin", "guildAdmin"), true);
  assert.equal(mayAccess("guildAdmin", "member"), true);
  assert.equal(mayAccess("member", "owner"), false);
  assert.equal(mayAccess("member", "guildAdmin"), false);
  assert.equal(mayAccess("member", "member"), true);
});

test("a member gets the leaderboard's public tab: no Button, no Settings, no Manage tab", () => {
  const page = tree(LEADERBOARD);
  const member = prunePage(page, "member", { data: { week: "member", top: "member" }, methods: { resetWeek: "guildAdmin" } })!;
  assert.deepEqual(member.data.map(fetch => fetch.name), ["week", "top"]);
  assert.deepEqual(member.methods, []);
  const tabs = member.root.c as PageNode[];
  assert.equal(tabs.length, 1);
  const [thisWeek] = tabs[0]!.c as PageNode[];
  assert.equal(thisWeek!.t, "Tab");
  assert.deepEqual(thisWeek!.p, { title: { lit: "This week" } });
  // The Manage tab lost its Button and Settings and so is gone with them.
  assert.deepEqual((tabs[0]!.c as PageNode[]).map(tab => (tab.p!.title as { lit: string }).lit), ["This week"]);
});

test("a manager and the owner see the leaderboard's whole page", () => {
  for (const viewer of ["guildAdmin", "owner"] as const) {
    const page = prunePage(tree(LEADERBOARD), viewer, { data: { week: "member", top: "member" }, methods: { resetWeek: "guildAdmin" } })!;
    assert.deepEqual(page.methods, ["resetWeek"]);
    const tabs = nodes(nodes(page.root.c)[0]!.c);
    assert.deepEqual(tabs.map(tab => (tab.p!.title as { lit: string }).lit), ["This week", "Manage"]);
    const manage = tabs[1]!.c as PageNode[];
    assert.deepEqual(manage.map(entry => entry.t), ["Button", "Settings"]);
    assert.deepEqual(manage[0]!.p!.action, { lit: "resetWeek" });
  }
});

test("a page above the viewer's access isn't sent at all", () => {
  const tickets = tree(TICKETS);
  assert.equal(prunePage(tickets, "member", { data: { stats: "guildAdmin" }, methods: { close: "guildAdmin" } }), null);
  const manager = prunePage(tickets, "guildAdmin", { data: { stats: "guildAdmin" }, methods: { close: "guildAdmin" } })!;
  assert.match(JSON.stringify(manager), /Settings/);
  assert.match(JSON.stringify(manager), /"close"/);
});

test("a node bound to data above the viewer's rights goes, with a Section left empty", () => {
  const page = node(`<Stat label="Members" value={bot.data("members").count} /><Stat label="Points" value={bot.data("points").total} />`);
  const pruned = prunePage(page, "member", { data: { members: "guildAdmin", points: "member" } })!;
  // "members" was fetch 0 and is gone; "points" is still there at its old index, which the value now points to as 0.
  assert.deepEqual(pruned.data.map(fetch => fetch.name), ["points"]);
  const section = child(pruned);
  assert.deepEqual((section.c as PageNode[]).map(stat => (stat.p!.label as { lit: string }).lit), ["Points"]);
  assert.equal(nodes(pruned.root.c)[0]!.t, "Section");
  assert.deepEqual(nodes(nodes(pruned.root.c)[0]!.c)[0]!.p!.value, { data: 0, path: ["total"] });

  const onlySecret = node(`<Stat label="Members" value={bot.data("members").count} />`);
  assert.equal(prunePage(onlySecret, "member", { data: { members: "guildAdmin" } }), null);
});

test("a method above the viewer's rights goes with its Button and Form", () => {
  for (const body of [
    `<Button action={bot.method("reset")} label="Reset" />`,
    `<Form action={bot.method("reset")}><Field name="a" label="A" type="text" /></Form>`,
  ]) {
    const page = node(body);
    const owner = prunePage(page, "owner", { methods: { reset: "guildAdmin" } })!;
    assert.deepEqual(owner.methods, ["reset"]);
    assert.equal(inside(owner).length, 1);
    assert.equal(prunePage(page, "member", { methods: { reset: "guildAdmin" } }), null);
  }
});

test("a Table keeps its data when only its actions column's method is above the viewer's rights", () => {
  const page = node(`<Table of={bot.data("rows")} columns={[{ key: "name", label: "Name" }]}>{(row) => <Button action={bot.method("boost")} label="Boost" />}</Table>`);
  const member = prunePage(page, "member", { data: { rows: "member" }, methods: { boost: "guildAdmin" } })!;
  const table = inside(member)[0]!;
  assert.equal(table.t, "Table");
  assert.deepEqual(table.p!.of, { data: 0, path: [] });
  assert.equal(table.row, undefined);
  const owner = prunePage(page, "owner", { data: { rows: "member" }, methods: { boost: "guildAdmin" } })!;
  assert.equal(inside(owner)[0]!.row!.t, "Button");
});

test("Settings is only for a manager", () => {
  const page = node(`<Settings /><Button action={bot.method("m")} label="Go" />`);
  for (const viewer of ["owner", "guildAdmin"] as const) {
    assert.deepEqual(nodes(nodes(prunePage(page, viewer, { methods: { m: "guildAdmin" } })!.root.c)[0]!.c).map(entry => entry.t), ["Settings", "Button"]);
  }
  assert.deepEqual(nodes(nodes(prunePage(page, "member", { methods: { m: "member" } })!.root.c)[0]!.c).map(entry => entry.t), ["Button"]);
});

test("data and methods with no declared access are the owner's", () => {
  const page = node(`<Stat label="a" value={bot.data("secret").a} /><Button action={bot.method("wipe")} label="Wipe" />`);
  assert.equal(prunePage(page, "guildAdmin", {}), null);
  const owner = prunePage(page, "owner", {})!;
  assert.deepEqual(owner.methods, ["wipe"]);
  assert.deepEqual(owner.data.map(fetch => fetch.name), ["secret"]);
});

test("a pruned tree's title moves with the data it reads", () => {
  // A title that reads a data result past a fetch the viewer may not make: the kept fetch is renumbered.
  const page: PageTree = {
    v: 1, id: "index", title: { data: 1, path: ["name"] }, access: "member", refresh: "live",
    data: [{ name: "secret", args: {} }, { name: "shown", args: {} }], methods: [], configKeys: [], sourceHash: "0",
    root: {
      t: "Page", p: { title: { data: 1, path: ["name"] } },
      c: [{ t: "Stat", p: { label: { lit: "a" }, value: { data: 1, path: ["a"] } } }],
    },
  };
  const member = prunePage(page, "member", { data: { secret: "owner", shown: "member" } })!;
  assert.deepEqual(member.data.map(fetch => fetch.name), ["shown"]);
  assert.deepEqual(member.title, { data: 0, path: ["name"] });
  assert.deepEqual(member.root.p!.title, { data: 0, path: ["name"] });
});

test("a Section the page wrote empty stays; one whose children were pruned goes", () => {
  const page = tree(`import { Page, Section, Stat, bot } from "@camel/ui";
export default (<Page title="t" access="member"><Section /><Section><Stat label="a" value={bot.data("secret").a} /></Section></Page>);`, {});
  const owner = prunePage(page, "owner", { data: { secret: "owner" } })!;
  assert.deepEqual(children(owner).map(entry => entry.t), ["Section", "Section"]);
  assert.equal(children(owner)[0]!.c, undefined);
  const member = prunePage(page, "member", { data: { secret: "owner" } })!;
  assert.deepEqual(children(member).map(entry => entry.t), ["Section"]);
  assert.equal(children(member)[0]!.c, undefined);
});


test("a Text with a forbidden binding is removed as a whole, including its config and literal siblings", () => {
  const page = node(`<Text>Private {bot.data("secret")}{config.name}</Text>`);
  assert.equal(prunePage(page, "member", { data: { secret: "owner" } }), null);
});

/** A members' list whose rows open a Window with `inside` in it. */
const windowed = (inside: string): PageTree => tree(`import { Page, Section, Text, List, Stat, Person, Window, bot } from "@camel/ui";
export default (<Page title="t" access="member">
<List of={bot.data("people")} opens="member">{(row) => <Text>{row.name}</Text>}</List>
<Window id="member" title="Member">{(row) => (<Section>${inside}</Section>)}</Window>
</Page>);`, {});
const WINDOW_ACCESS = { data: { people: "member", person: "guildAdmin", cases: "guildAdmin" } } as const;

test("a member gets no Window whose data is for admins; the list's opens is left, and opens nothing", () => {
  const page = windowed(`<Stat label="Strikes" value={bot.data("person", { user: row.user_id }).strikes} />
<List of={bot.data("cases", { member: row.user_id })}>{(item) => <Text>{item.reason}</Text>}</List>`);
  assert.deepEqual(page.data.map(fetch => fetch.name), ["people", "person", "cases"]);
  const admin = prunePage(page, "guildAdmin", WINDOW_ACCESS)!;
  assert.deepEqual(children(admin).map(entry => entry.t), ["List", "Window"]);
  assert.equal(admin.data.length, 3);
  // Every part of the Window reads admin data, so nothing is left of its content, and the Window goes with it.
  const member = prunePage(page, "member", WINDOW_ACCESS)!;
  assert.deepEqual(children(member).map(entry => entry.t), ["List"]);
  assert.deepEqual(member.data, [{ name: "people", args: {} }]);
  assert.doesNotMatch(JSON.stringify(member), /Window|"person"|"cases"|user_id/);
  // The list still says which Window its rows open. A renderer opens a row only when it finds that Window, so this is harmless.
  assert.deepEqual(child(member).p!.opens, { lit: "member" });
  assert.equal(member.kit, 2);
});

test("what a member keeps of a Window is the parts that read only its row", () => {
  const page = windowed(`<Person name={row.name} /><Stat label="Strikes" value={bot.data("person", { user: row.user_id }).strikes} />`);
  const member = prunePage(page, "member", WINDOW_ACCESS)!;
  assert.deepEqual(children(member).map(entry => entry.t), ["List", "Window"]);
  const kept = child(member, 1);
  assert.deepEqual(kept.p, { id: { lit: "member" }, title: { lit: "Member" } });
  // The Person shows what the row already has. The admins' fetch, and the Stat that read it, are gone.
  assert.deepEqual(kept.row, { t: "Section", p: {}, c: [{ t: "Person", p: { name: { row: ["name"] } } }] });
  assert.deepEqual(member.data, [{ name: "people", args: {} }]);
  assert.doesNotMatch(JSON.stringify(member), /"person"|user_id|Strikes/);
});

test("kit 3 leaves prune all data-bound props and keep the surviving data indexes", () => {
  for (const body of [
    '<Progress value={bot.data("secret").points} /><Message of={bot.data("public").message} />',
    '<Message of={bot.data("secret").message} /><Progress value={bot.data("public").points} />',
    '<Progress value={1} max={bot.data("secret").max} /><Message of={bot.data("public")} />',
    '<Progress value={1} label={bot.data("secret").label} /><Message of={bot.data("public")} />',
    '<Message of="Hi" when={bot.data("secret").visible} /><Progress value={bot.data("public").points} />',
  ]) {
    const page = node(body);
    const member = prunePage(page, "member", { data: { secret: "owner", public: "member" } })!;
    assert.equal(member.v, 1);
    assert.equal(member.kit, 3);
    assert.deepEqual(member.data, [{ name: "public", args: {} }]);
    assert.equal(inside(member).length, 1);
    assert.doesNotMatch(JSON.stringify(member), /"secret"|"data":1/);
    assert.equal(inside(prunePage(page, "owner", { data: { secret: "owner", public: "member" } })!).length, 2);
  }
  assert.equal(prunePage(node('<Message of={bot.data("secret")} />'), "member"), null);
  assert.equal(prunePage(node('<Progress value={bot.data("secret")} />'), "member"), null);
});

test("a fold keeps its props and row values and disappears when its contents are pruned", () => {
  const page = node('<Section title="Empty" fold /><Section title="Private" fold><Message of={bot.data("secret")} /></Section><Section title="Mixed" fold icon="users"><Progress value={bot.data("secret").points} /><Message of="Public" /></Section>');
  const member = prunePage(page, "member")!;
  assert.deepEqual(inside(member).map(part => part.p!.title), [{ lit: "Empty" }, { lit: "Mixed" }]);
  assert.deepEqual(inside(member)[1]!.p, { title: { lit: "Mixed" }, fold: { lit: true }, icon: { lit: "users" } });
  assert.deepEqual(nodes(inside(member)[1]!.c).map(part => part.t), ["Message"]);
  assert.equal(prunePage(node('<Section title={bot.data("secret").title} fold><Message of="Public" /></Section>'), "member"), null);
  const rows = tree('import { Page, List, Section, Progress, Message, bot } from "@camel/ui"; export default <Page title="Rows" access="member"><List of={bot.data("rows")}>{(row) => <Section title={row.name} fold><Progress value={row.points} /><Message of={row.message} /></Section>}</List></Page>;', {});
  const pruned = prunePage(rows, "member", { data: { rows: "member" } })!;
  assert.deepEqual(pruned.root, rows.root);
  assert.equal(pruned.kit, 3);
});

test("unless stays an ordinary value for resolution and access pruning", () => {
  const page = node('<Text when={!bot.data("secret").hidden}>Secret</Text><Stat label="Points" value={bot.data("public").points} unit="XP" when={!bot.data("public").hidden} />');
  const member = prunePage(page, "member", { data: { secret: "owner", public: "member" } })!;
  assert.equal(member.kit, 3);
  assert.deepEqual(member.data.map(fetch => fetch.name), ["public"]);
  assert.equal(inside(member).length, 1);
  const stat = inside(member)[0]!;
  assert.deepEqual(stat.p!.unless, { data: 0, path: ["hidden"] });
  assert.deepEqual(resolveProps(stat, { data: [{ points: 10, hidden: false }] }), { label: "Points", value: 10, unit: "XP", unless: false });
  assert.equal(prunePage(node('<Text when={!bot.data("secret").hidden}>Secret</Text>'), "member", { data: { secret: "owner" } }), null);
  assert.deepEqual(resolveProp({ row: ["entered"] }, { row: { entered: true } }), true);
  assert.deepEqual(resolveProp({ config: "hidden" }, { config: { hidden: false } }), false);
});

const kit4Tree = (body: string) => tree(`import { Page, Section, Text, Table, List, Tabs, Tab, Form, Field, FieldList, Message, Switch, Button, bot, config } from "@camel/ui";
  export default <Page title="Test" access="member">${body}</Page>;`, {});

test("kit 4 prunes a count or reorder action without dropping its tab or list", () => {
  const original = kit4Tree(`<Tabs><Tab title="Queue" count={bot.data("private").count}><Text>{bot.data("public").label}</Text></Tab></Tabs>
    <List of={bot.data("public").rows} reorder={bot.method("adminMove")} reorderArgs={{group:config.group}}>{(row) => <Text>{row.name}</Text>}</List>
    <Table of={bot.data("public").rows} reorder={bot.method("move")} columns={[{key:"name",label:"Name"}]} />
    <Switch label="Enabled" value={true} action={bot.method("adminSwitch")} />`);
  const before = JSON.stringify(original);
  const pruned = prunePage(original,"member",{data:{public:"member",private:"owner"},methods:{move:"member",adminMove:"owner",adminSwitch:"owner"}})!;
  const [tabs,list,table] = children(pruned);
  assert.equal(children(pruned).length,3);
  assert.equal(nodes(tabs!.c)[0]!.p!.count,undefined);
  assert.deepEqual(nodes(nodes(tabs!.c)[0]!.c)[0]!.c,[{data:0,path:["label"]}]);
  assert.equal(list!.p!.reorder,undefined);
  assert.equal(list!.p!.reorderArgs,undefined);
  assert.deepEqual(table!.p!.reorder,{lit:"move"});
  assert.deepEqual(pruned.methods,["move"]);
  assert.equal(JSON.stringify(original),before);
});

test("kit 4 allowed counts remap data and denied reorder args preserve the list", () => {
  const original = kit4Tree('<Tabs><Tab title="A" count={bot.data("private").count}><Text>A</Text></Tab><Tab title="B" count={bot.data("public").count}><Text>B</Text></Tab></Tabs><List of={bot.data("public").rows} reorder={bot.method("move")}>{(row)=><Text>{row.name}</Text>}</List>');
  // Stored trees can contain a now-inaccessible argument even if a newer compiler refuses that read.
  children(original)[1]!.p!.reorderArgs={args:{group:{data:0,path:["group"]}}};
  const pruned=prunePage(original,"member",{data:{private:"owner",public:"member"},methods:{move:"member"}})!;
  assert.deepEqual(nodes(child(pruned).c)[1]!.p!.count,{data:0,path:["count"]});
  assert.equal(children(pruned)[1]!.p!.reorder,undefined);
  assert.equal(children(pruned)[1]!.p!.reorderArgs,undefined);
  assert.deepEqual(pruned.methods,[]);
});

test("pruning live Forms removes copied defaults and remaps later fetches", () => {
  const original = kit4Tree('<Text>Public</Text><Form action={bot.method("save")} args={{internal:"staff-only"}}><Field name="text" label="Text" type="text" default="private-default" /><Message of={bot.data("preview")} live /></Form><Text>{bot.data("public").label}</Text>');
  const before=JSON.stringify(original);
  const pruned=prunePage(original,"member",{methods:{save:"owner"},data:{preview:"member",public:"member"}})!;
  assert.deepEqual(pruned.data,[{name:"public",args:{}}]);
  assert.deepEqual(children(pruned)[1]!.c,[{data:0,path:["label"]}]);
  assert.doesNotMatch(JSON.stringify(pruned),/staff-only|private-default/);
  assert.equal(JSON.stringify(original),before);
});

test("pruning a controller removes dependent Fields and their copies in live preview args", () => {
  const fields = '<Field name="kind" label="Kind" type="select" choices={[{label:"Private",value:"private-kind"}]} default={bot.data("private").kind} /><Field name="detail" label="Detail" type="text" default="private-detail" showIf={{key:"kind",equals:"private-kind"}} /><Field name="public" label="Public" type="text" default="hello" />';
  const original=kit4Tree('<Form action={bot.method("save")}>'+fields+'<FieldList name="questions" label="Questions" default={[{kind:"private-kind",detail:"private-detail",public:"hello"}]}>'+fields+'</FieldList><Message of={bot.data("preview")} live /></Form>');
  const before=JSON.stringify(original);
  const pruned=prunePage(original,"member",{methods:{save:"member"},data:{private:"owner",preview:"member"}})!;
  assert.doesNotMatch(JSON.stringify(pruned),/private-kind|private-detail/);
  const fieldsKept=nodes(child(pruned).c);
  assert.deepEqual(fieldsKept.map(field=>field.t),["Field","FieldList","Message"]);
  assert.deepEqual(fieldsKept[1]!.p!.default,{lit:[{public:"hello"}]});
  assert.deepEqual(pruned.data,[{name:"preview",args:{public:{lit:"hello"},questions:{lit:[{public:"hello"}]}}}]);
  assert.equal(JSON.stringify(original),before);
});

test("a pruned reorder method stays named when another surviving action still uses it", () => {
  const original=kit4Tree('<List of={bot.data("private")} reorder={bot.method("move")}>{(row)=><Text>{row.name}</Text>}</List><Button label="Move" action={bot.method("move")} />');
  const pruned=prunePage(original,"member",{data:{private:"owner"},methods:{move:"member"}})!;
  assert.deepEqual(pruned.methods,["move"]);
  assert.equal(children(pruned).length,1);
});
