import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PAGE_EACH, PAGE_NAME_DEPTH, PAGE_NAME_PATHS, PAGE_NAME_STEPS, PAGE_NAME_NODES, PAGE_NAME_CACHE_NODES, PagePathBuilder, PagePathCache, pageNameCache, pagePaths, walkPagePaths, type PageNamePath, type PagePaths } from "../src/api/page-paths.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import { compilePages } from "../src/api/pages.ts";
import { offeredFields, pageBoundedArgs, pageFieldValues, pageMentionIds, pageMessagePaths, pageNormalizedArgs, pageVisibleArgs } from "../src/api/page-fields.ts";
import { PAGE_ARGS_BYTES, PageRoutes } from "../src/api/page-routes.ts";
import { formatPageUsers, pageUserPaths } from "../src/api/page-users.ts";
import type { PageMentionPath } from "../src/api/page-fields.ts";
import type { BotManifest } from "../src/types.ts";

const page = (body: string) => `import { Page, Table, List, Window, Section, Text, Form, Field, FieldList, bot } from "@camel/ui"; export default <Page title="Test">${body}</Page>`;
const range = (length: number) => Array.from({ length }, (_, i) => i);
const compile = (bodies: string[], names = ["rows"]) => {
  const result = compilePages(Object.fromEntries(bodies.map((body, i) => [`ui/p${i}.tsx`, page(body)])), {
    ui: { data: Object.fromEntries(names.map(name => [name, { access: "owner" }])), methods: { save: { access: "owner" } } },
  } as unknown as BotManifest);
  assert.deepEqual(result.problems, []);
  return result.pages;
};

test("B2 mention attack: 290 openers × 290 markdown Texts dedupe across ten pages", t => {
  const body = '<Table of={bot.data("rows").rows} columns={[{key:"n",label:"N"}]} opens="w" />'.repeat(290)
    + '<Window id="w" title="Row">{(row) => <Section>' + '<Text format="markdown">{row.bio}</Text>'.repeat(290) + '</Section>}</Window>';
  const pages = compile(Array(10).fill(body));
  const value = { rows: Array.from({ length: 21_000 }, () => ({})) };
  assert.ok(JSON.stringify(value).length < 64_000);
  const start = performance.now();
  const paths = pageMessagePaths(pages, "rows");
  assert.equal(paths.count, 1);
  assert.deepEqual([...pageMentionIds({ rows: [{ bio: "<@300000000000000001>" }] }, paths).users], ["300000000000000001"]);
  assert.equal(pageMessagePaths(pages, "rows"), paths, "paths are cached for this version and data name");
  assert.equal(pageMentionIds(value, paths).users.size, 0);
  const ms = performance.now() - start;
  t.diagnostic(`B2 mention attack (ten pages, cold paths + 21,000 rows): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 250, `mention attack took ${ms.toFixed(2)} ms`);
});

test("distinct mention paths read each answer property once and stop when the id caps fill", () => {
  let reads = 0;
  const paths: PageMentionPath[] = range(500).map(i => ({ path: ["rows", PAGE_EACH, `p${i}`], format: "markdown" }));
  const value = { rows: range(200).map(() => ({ get unused() { reads++; return ""; } })) };
  pageMentionIds(value, paths);
  assert.ok(reads <= 200, `walked irrelevant fields ${reads} times`);
  let visited = 0;
  const rows = range(100).map(i => ({ get words() {
    visited++;
    const id = String(300000000000000000n + BigInt(i));
    return `<@${id}> <@&${id}> <#${id}>`;
  } }));
  const ids = pageMentionIds({ rows }, [{ path: ["rows", PAGE_EACH, "words"], format: "markdown" }]);
  assert.equal(visited, 50);
  assert.deepEqual([ids.users.size, ids.roles.size, ids.channels.size], [50, 50, 50]);
});

test("user names dedupe dense columns and walk a large answer without promises per empty row", async t => {
  const columns = range(1500).map(i => `{key:"p${i}",label:"N",format:"user"}`).join(",");
  const pages = compile([`<Table of={bot.data("rows").rows} columns={[${columns}]} />`]);
  const value = { rows: Array.from({ length: 21_000 }, () => ({})) };
  const start = performance.now();
  const paths = pageUserPaths(pages, "rows");
  assert.equal(pageUserPaths(pages, "rows"), paths);
  assert.equal(await formatPageUsers(pages, "rows", value, new Map(), async () => { throw new Error("No ids"); }), value);
  const ms = performance.now() - start;
  t.diagnostic(`User paths (1,500 distinct columns + 21,000 rows): ${ms.toFixed(2)} ms`);
  assert.ok(ms < 250, `user paths took ${ms.toFixed(2)} ms`);
  const repeated = compile(['<Table of={bot.data("rows").rows} columns={[{key:"id",label:"N",format:"user"}]} />'.repeat(290)]);
  assert.equal(pageUserPaths(repeated, "rows").count, 1);
  const ids = { rows: [{ id: "300000000000000001" }, { id: "300000000000000001" }] };
  let calls = 0;
  assert.deepEqual(await formatPageUsers(repeated, "rows", ids, new Map(), async () => { calls++; return "Name"; }), { rows: [{ id: "@Name" }, { id: "@Name" }] });
  assert.equal(calls, 1);
  assert.equal(ids.rows[0].id, "300000000000000001", "the handler's answer is unchanged");
});

test("B2 method attack: 4,250 declared cells never multiply 16,000 submitted rows", t => {
  for (const type of ["text", "color"]) {
    const pages = compile(range(10).map(p => range(85).map(f => '<Form action={bot.method("save")}><FieldList name="q" label="Q">'
      + range(5).map(c => `<Field name="k${p * 425 + f * 5 + c}" label="L" type="${type}" />`).join("") + '</FieldList></Form>').join("")));
    const args = { q: Array(16_000).fill(0) };
    assert.ok(JSON.stringify(args).length < 32_768);
    const start = performance.now();
    const fields = offeredFields(pages, pages, "save");
    assert.equal(offeredFields(pages, pages, "save"), fields, "offerings are cached");
    assert.equal(pageBoundedArgs(fields, args)?.field, "q");
    const cold = performance.now() - start;
    const warmStart = performance.now();
    for (let i = 0; i < 100; i++) assert.equal(pageBoundedArgs(offeredFields(pages, pages, "save"), args)?.field, "q");
    const warm = (performance.now() - warmStart) / 100;
    t.diagnostic(`B2 ${type} cells: cold ${cold.toFixed(2)} ms; cached refusal ${warm.toFixed(3)} ms`);
    assert.ok(cold < 250 && warm < 5, `method work took cold ${cold} ms, cached ${warm} ms`);
    // A legal sparse call visits its one sent cell, even though 4,250 are declared.
    const sparse = { q: [{ k0: type === "color" ? "657930" : "hello" }] };
    assert.equal(pageBoundedArgs(fields, sparse), null);
    const sent = pageNormalizedArgs(fields, pageVisibleArgs(pages, "save", sparse));
    assert.deepEqual(pageFieldValues(fields, sent).map(({ field }) => field.name), ["q", "q.0.k0"]);
    assert.deepEqual(sent, { q: [{ k0: type === "color" ? 657930 : "hello" }] });
  }
});

test("B2 controller attack: 3,000 dependents reject a 16,300-entry select before visibility", async t => {
  // The review's probe p14: on each of ten pages, a Form with one select of 25 choices and 300 text Fields shown for 24
  // of them. A sent array no choice matches makes a visibility pass scan all of it for each dependent it was sent.
  const choices = range(25).map(i => `{label:"C${i}",value:${i}}`).join(",");
  const equals = range(24).map(i => i + 1).join(",");
  const names = range(10).flatMap(p => range(300).map(i => `f${p}_${i}`));
  const pages = compile(range(10).map(p => `<Form action={bot.method("save")}><Field name="mode" label="Mode" type="select" choices={[${choices}]} />`
    + names.slice(p * 300, p * 300 + 300).map(name => `<Field name="${name}" label="F" type="text" showIf={{key:"mode",equals:[${equals}]}} />`).join("") + "</Form>"));
  assert.equal(JSON.stringify(pages).match(/"showIf"/g)?.length, 3_000);
  // Through the route, which bounds what was sent before visibility, normalisation or the field checks.
  const G = "100000000000000001", events: unknown[] = [];
  const manifest = { ui: { data: {}, methods: { save: { access: "owner" } } } };
  const bots = { setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, manifest, pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async (_bot: string, _user: string, _build: unknown, event: { args: unknown }) => { events.push(event.args); return { ok: true, result: event.args }; } };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: "owner", guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  const session = { id: "cost-session", user: { id: "300000000000000001", name: "Owner", avatarUrl: null } };
  let n = 0;
  const call = (args: Record<string, unknown>) => routes.call(session, "bot", { guild: G, preview: false, version: 1, id: `cost-call-${++n}`, method: "save", args });
  const zeros = (length: number) => Array(length).fill(0);
  // The review's body, cold (the version's pages pruned and its fields declared on this call). Then, warm, one that also
  // sends 1,400 dependents: a visibility pass on that reads 8,000 entries 24 ways for each (360 ms on a laptop, 560 ms
  // on a pool sprite), so a refusal within 50 ms means the bound ran before it.
  const attacks: Array<[string, Record<string, unknown>, number]> = [
    ["16,300 zeros, cold", { mode: zeros(16_300) }, 250],
    ["8,000 zeros and 1,400 dependents, warm", { ...Object.fromEntries(names.slice(0, 1_400).map(name => [name, 0])), mode: zeros(8_000) }, 50],
  ];
  for (const [what, args, most] of attacks) {
    assert.ok(Buffer.byteLength(JSON.stringify(args)) <= PAGE_ARGS_BYTES, `${what}: under the size cap, so the cap is not what refuses it`);
    const start = performance.now();
    await assert.rejects(call(args), (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "mode" && error.message === "Pick from the list.");
    const ms = performance.now() - start;
    t.diagnostic(`B2 controller attack, ${what}: refused in ${ms.toFixed(2)} ms`);
    assert.ok(ms < most, `${what}: controller work took ${ms.toFixed(2)} ms`);
  }
  assert.equal(events.length, 0, "the bot never ran");
  // A bounded value still goes through visibility: a choice the dependents don't show hides them, one they do keeps them.
  assert.deepEqual(await call({ mode: 0, f0_0: "hello" }), { ok: true, result: { mode: 0 } });
  assert.deepEqual(await call({ mode: 1, f0_0: "hello" }), { ok: true, result: { mode: 1, f0_0: "hello" } });
});

test("overlapping wildcard and explicit paths join formats only at the value", async () => {
  let reads = 0;
  const rows = [{ get words() { reads++; return "<@300000000000000001>"; } }];
  const ids = pageMentionIds({rows}, [
    {path:["rows",PAGE_EACH,"words"],format:"markdown"},
    {path:["rows",0,"words"],format:"markdown"},
    {path:["rows",0,"words"],format:"role"},
  ]);
  assert.equal(reads,1);
  assert.deepEqual([...ids.users],["300000000000000001"]);
  assert.equal(ids.roles.size,0);
  const both = pageMentionIds({ rows: [{ id: "300000000000000001" }] }, [
    { path: ["rows", PAGE_EACH, "id"], format: "role" }, { path: ["rows", 0, "id"], format: "channel" },
  ]);
  assert.deepEqual([...both.roles], ["300000000000000001"]);
  assert.deepEqual([...both.channels], ["300000000000000001"]);
  const pages = compile(['<Text format="user">{bot.data("rows").rows[0].id}</Text><Table of={bot.data("rows").rows} columns={[{key:"id",label:"N",format:"user"}]} />']);
  let calls = 0;
  assert.deepEqual(await formatPageUsers(pages,"rows",{rows:[{id:"300000000000000001"}]},new Map(),async()=>{calls++;return "Here";}),{rows:[{id:"@Here"}]});
  assert.equal(calls,1);
});

test("round 3: a column key can't hold the path wildcard *", () => {
  const result = compilePages({ "ui/index.tsx": page('<Table of={bot.data("rows")} columns={[{ key: "*.0", label: "Who", format: "user" }]} />') }, {
    ui: { data: { rows: { access: "owner" } }, methods: {} },
  } as unknown as BotManifest);
  assert.equal(result.problems[0]?.code, "column_key");
});

const U = "300000000000000001", V = "300000000000000002", W = "300000000000000003";
const stored = (nodes: PageNode[]): PageTree => ({ v: 1, id: "old", title: { lit: "Old" }, access: "member", refresh: "off",
  data: [{ name: "rows", args: {} }], methods: [], configKeys: [], sourceHash: "old", root: { t: "Page", c: nodes } });
const oldTable = (keys: string[], format: string): PageTree => stored([{ t: "Table", p: {
  of: { data: 0, path: ["rows"] }, columns: { lit: keys.map(key => ({ key, label: "", format })) },
} }]);
const measured = async (t: TestContext, label: string, run: () => unknown | Promise<unknown>, retained = false) => {
  globalThis.gc?.();
  const before = process.memoryUsage().heapUsed, start = performance.now();
  await run();
  const ms = performance.now() - start, heap = Math.max(0, process.memoryUsage().heapUsed - before);
  t.diagnostic(`${label}: ${ms.toFixed(2)} ms, heap growth ${(heap / 1_000_000).toFixed(2)} MB`);
  assert.ok(ms < 250, `${label}: ${ms.toFixed(2)} ms`);
  assert.ok(heap < 100_000_000, `${label}: heap grew ${heap} bytes`);
  if (retained) {
    globalThis.gc?.();
    const growth = Math.max(0, process.memoryUsage().heapUsed - before);
    t.diagnostic(`${label}: retained ${(growth / 1_000_000).toFixed(2)} MB${globalThis.gc ? " after GC" : " (GC not exposed)"}`);
    assert.ok(growth < 100_000_000, `${label}: retained ${growth} bytes`);
  }
};

test("security 3: the wildcard-depth page builds and walks within the name budgets", async t => {
  // Released trees bypass today's compiler, which now rejects these keys.
  const keys = range(10).flatMap(depth => range(7).map(leaf => `${"*.".repeat(depth)}${leaf}`));
  const pages = [oldTable(keys, "markdown")];
  let row: unknown = { "6": `<@${U}>` };
  for (let i = 0; i < 9; i++) row = { "*": row };
  await measured(t, "wildcard depth 9, 70 columns", () => {
    const paths = pageMessagePaths(pages, "rows");
    assert.equal(paths.count, 70);
    assert.deepEqual([...pageMentionIds({ rows: [row] }, paths).users], [U]);
    assert.equal(pageMentionIds({ rows: [[`<@${V}>`]] }, paths).users.size, 1, "the explicit column 0 still reads index 0");
  });
});

test("security 4: x[0] × 13 with 1,200 columns has no wildcard-index expansion", async t => {
  const bodies = range(4).map(p => range(14).map(depth => `<Table of={bot.data("rows").x${"[0]".repeat(depth)}} columns={[${range(7).map(i => `{key:"${i}",label:"",format:"markdown"}`).join(",")}]} />`).join("")
    + `<Table of={bot.data("rows").x${"[0]".repeat(13)}} columns={[${range(1200).map(i => `{key:"k${p * 1200 + i}",label:"",format:"markdown"}`).join(",")}]} />`);
  const pages = compile(bodies);
  let x: unknown = [{ k0: `<@${U}>` }];
  for (let i = 0; i < 13; i++) x = [x];
  await measured(t, "four pages, x[0] × 13, 1,200 columns", () => {
    const paths = pageMessagePaths(pages, "rows");
    assert.equal(paths.count, PAGE_NAME_PATHS);
    assert.deepEqual([...pageMentionIds({ x }, paths).users], [U]);
  });
});

test("security 4: 800 keys and 800 indices across ten pages stay bounded", async t => {
  const pages = compile(range(10).map(p => `<Table of={bot.data("rows").x} columns={[${range(800).map(i => `{key:"k${p * 800 + i}",label:"",format:"markdown"}`).join(",")}]} />`
    + `<Text format="markdown">${range(800).map(i => `{bot.data("rows").x[${p * 800 + i}]}`).join("")}</Text>`));
  await measured(t, "ten pages, 800 keys and indices each", () => {
    const paths = pageMessagePaths(pages, "rows");
    assert.equal(paths.count, PAGE_NAME_PATHS);
    assert.deepEqual([...pageMentionIds({ x: [{ k0: `<@${U}>` }, `<@${V}>`] }, paths).users], [U, V]);
  });
});

test("security 4: old trees with * keys keep literal fields and bounded user-name work", async t => {
  const keys = range(11).flatMap(depth => range(7).map(leaf => `${"*.".repeat(depth)}${leaf}`))
    .concat(range(900).map(i => `${"*.".repeat(10)}k${i}`));
  for (const format of ["markdown", "user"]) {
    const pages = [oldTable(keys, format), oldTable(keys, format)];
    let row: unknown = { k0: format === "user" ? U : `<@${U}>` };
    for (let i = 0; i < 10; i++) row = { "*": row };
    await measured(t, `two old ${format} pages, depth 10 and 900 keys`, async () => {
      if (format === "markdown") assert.deepEqual([...pageMentionIds({ rows: [row] }, pageMessagePaths(pages, "rows")).users], [U]);
      else {
        assert.equal(pageUserPaths(pages, "rows").count, keys.length);
        let calls = 0;
        const value = { rows: [row] };
        const result = await formatPageUsers(pages, "rows", value, new Map(), async id => { assert.equal(id, U); calls++; return "Name"; });
        assert.equal(calls, 1);
        assert.match(JSON.stringify(result), /@Name/);
        assert.ok(!JSON.stringify(value).includes("@Name"), "the raw answer is unchanged");
      }
    });
  }
});

test("security 4: 280 distinct Window openers across three and ten pages never build the product", async t => {
  for (const count of [3, 10]) {
    const pages = compile(range(count).map(p => range(280).map(i => `<List of={bot.data("rows").r${p * 280 + i}} opens="w">{(row) => <Text>x</Text>}</List>`).join("")
      + `<Window id="w" title="Row">{(row) => <Section><Text format="markdown">${range(1500).map(i => `{row.b${i}}`).join("")}</Text></Section>}</Window>`));
    await measured(t, `${count} pages, 280 openers × 1,500 reads`, () => {
      const paths = pageMessagePaths(pages, "rows");
      assert.equal(paths.count, PAGE_NAME_PATHS);
      const value = { r0: [{ b0: `<@${U}>` }], r1: [{ b499: `<@${V}>`, b500: `<@${W}>` }], r2: [{ b0: `<@${W}>` }] };
      assert.deepEqual([...pageMentionIds(value, paths).users], [U, V], "only the first 2,000 distinct opener/read pairs are kept");
    });
  }
});

test("name paths stop generating at the cap, count formats once, and retain shared Window suffixes", () => {
  let generated = 0;
  const paths = pagePaths((function* () {
    for (let i = 0; i < PAGE_NAME_PATHS + 10; i++) { generated++; yield { path: [`p${i}`], value: true }; }
  })());
  assert.equal(paths.count, PAGE_NAME_PATHS);
  assert.equal(generated, PAGE_NAME_PATHS);
  const window = new PagePathBuilder<string>();
  window.add(["words"], "markdown"); window.add(["words"], "role");
  const result = new PagePathBuilder<string>();
  result.attach(["a", PAGE_EACH], window.root); result.attach(["b", PAGE_EACH], window.root);
  result.attach(["a", PAGE_EACH], window.root);
  assert.equal(result.root.count, 2);
  assert.equal(result.root.children.get("a")!.children.get(PAGE_EACH), window.root);
  assert.equal(result.root.children.get("b")!.children.get(PAGE_EACH), window.root);
  result.add(["a", PAGE_EACH, "onlyA"], "channel");
  const seen: Array<[unknown, string[]]> = [];
  walkPagePaths({ a: [{ words: "A", onlyA: "C" }], b: [{ words: "B", onlyA: "hidden" }] }, result.root,
    (value, formats) => { seen.push([value, [...formats]]); return value; });
  assert.deepEqual(seen, [["A", ["markdown", "role"]], ["C", ["channel"]], ["B", ["markdown", "role"]]]);
  assert.equal(window.root.count, 1, "later reads never mutate a shared Window");
  assert.equal(result.root.count, 3);
});

test("every walk has a step budget, including overlap, copy-on-write and calls with no stop callback", () => {
  const paths = pagePaths(range(10).flatMap(depth => range(7).map(leaf => ({
    path: ["rows", PAGE_EACH, ...Array<typeof PAGE_EACH>(depth).fill(PAGE_EACH), String(leaf)] as PageNamePath, value: true,
  }))));
  let visits = 0, leaf: unknown = Array(7).fill("id");
  const originalLeaf = leaf;
  for (let i = 0; i < 9; i++) leaf = Array(7).fill(leaf);
  const answer = { rows: [leaf] };
  const result = walkPagePaths(answer, paths, value => { visits++; return typeof value === "string" ? "name" : value; });
  assert.ok(visits > 0 && visits <= PAGE_NAME_STEPS);
  assert.notEqual(result, answer);
  assert.deepEqual(originalLeaf, Array(7).fill("id"), "formatting never changes the input");
  // A single wildcard leaf has one root visit, one child probe and one leaf visit per entry.
  const linear = pagePaths([{ path: [PAGE_EACH], value: true }]);
  let read = 0;
  const many = Array.from({ length: PAGE_NAME_STEPS }, () => ({ get value() { read++; return "id"; } }));
  const changed = walkPagePaths(many, linear, value => { (value as { value: string }).value; return "named"; }) as unknown[];
  assert.equal(read, Math.floor((PAGE_NAME_STEPS - 1) / 2));
  assert.equal(changed[read - 1], "named"); assert.equal(changed[read], many[read]);
  assert.equal(many[0]!.value, "id");
  let stopped = 0;
  walkPagePaths(many, linear, value => { stopped++; return value; }, () => stopped >= 3);
  assert.equal(stopped, 3);
});

test("stored * and 00 keys are literal for mention paths, columns and user names", async () => {
  const columns = [{ key: "*.id", label: "Star", format: "markdown" }, { key: "00", label: "Zero", format: "role" }];
  const pages = [stored([{ t: "Table", p: { of: { data: 0, path: ["rows"] }, columns: { lit: columns } } }])];
  const rows = [{ "*": { id: `<@${U}>` }, "00": V, "0": W, other: { id: `<@${W}>` } }];
  const ids = pageMentionIds({ rows }, pageMessagePaths(pages, "rows"));
  assert.deepEqual([...ids.users], [U]); assert.deepEqual([...ids.roles], [V]);
  assert.deepEqual([...pageMentionIds({ "*": `<@${U}>`, other: `<@${W}>` }, [{ path: ["*"], format: "markdown" }]).users], [U]);
  assert.equal(pageMentionIds([`<@${W}>`], [{ path: ["*"], format: "markdown" }]).users.size, 0);
  assert.equal(pageMentionIds({ "*": `<@${W}>` }, [{ path: [PAGE_EACH], format: "markdown" }]).users.size, 0);
  const people = [oldTable(["*.id", "00"], "user")];
  const value = { rows: [{ "*": { id: U }, "00": V, "0": W }] };
  const found: string[] = [];
  assert.deepEqual(await formatPageUsers(people, "rows", value, new Map(), async id => { found.push(id); return id === U ? "Star" : "Zero"; }),
    { rows: [{ "*": { id: "@Star" }, "00": "@Zero", "0": W }] });
  assert.deepEqual(found, [U, V]);
});

test("user paths cap distinct fields across pages and leave later ids unchanged", async () => {
  const pages = range(3).map(p => oldTable(range(1000).map(i => `p${p * 1000 + i}`), "user"));
  const paths = pageUserPaths(pages, "rows");
  assert.equal(paths.count, PAGE_NAME_PATHS);
  const value = { rows: [{ p1999: U, p2000: V }] };
  assert.deepEqual(await formatPageUsers(pages, "rows", value, new Map(), async id => { assert.equal(id, U); return "Here"; }),
    { rows: [{ p1999: "@Here", p2000: V }] });
});

test("security 5: 8,000-part list prefixes with 700 columns are refused once per list", async t => {
  for (const count of [1, 3]) for (const format of ["user", "markdown"]) {
    let lengths = 0;
    const pages = range(count).map(p => {
      const of = new Proxy(Array<string>(8_000).fill("a"), { get(target, key, receiver) {
        if (key === "length") lengths++;
        if (key === Symbol.iterator) assert.fail("an overlong prefix must never be copied");
        return Reflect.get(target, key, receiver);
      } });
      return stored([{ t: "Table", p: { of: { data: 0, path: of }, columns: { lit:
        range(700).map(i => ({ key: `k${p * 700 + i}`, label: "", format })),
      } } }]);
    });
    await measured(t, `${count} pages, 8,000-part of, 700 ${format} columns`, async () => {
      if (format === "user") {
        const paths = pageUserPaths(pages, "rows");
        assert.equal(paths.count, 0);
        assert.equal(pageUserPaths(pages, "rows"), paths, "the trie itself is cached");
        const answer = { a: U };
        assert.equal(await formatPageUsers(pages, "rows", answer, new Map(), async () => { assert.fail("no names below a refused path"); }), answer);
      } else {
        const paths = pageMessagePaths(pages, "rows");
        assert.equal(paths.count, 0);
        assert.equal(pageMessagePaths(pages, "rows"), paths);
        assert.equal(pageMentionIds({ a: `<@${U}>` }, paths).users.size, 0);
      }
      assert.equal(lengths, count, "each list's of is refused from its length alone");
    });
  }
});

const nested = (path: PageNamePath, value: unknown): unknown => {
  for (let i = path.length - 1; i >= 0; i--) value = path[i] === PAGE_EACH ? [value] : { [String(path[i])]: value };
  return value;
};

test("security 5: 32-part direct, column and row paths find names; 33-part paths keep ids", async () => {
  for (const depth of [32, 33]) for (const shape of ["direct", "column-prefix", "column-key", "row", "row-key"]) {
    const path = Array<string>(shape === "direct" ? depth : depth - 2).fill("a");
    const longKey = shape === "column-key" || shape === "row-key";
    const of = longKey ? ["rows"] : path;
    const read: PageNamePath = shape === "direct" ? path : longKey ? ["rows", PAGE_EACH, ...path] : [...path, PAGE_EACH, "id"];
    const pagesFor = (format: string) => [stored([shape === "direct"
      ? { t: "Text", p: { format: { lit: format } }, c: [{ data: 0, path }] }
      : shape === "row" || shape === "row-key"
        ? { t: "List", p: { of: { data: 0, path: of } }, row: { t: "Text", p: { format: { lit: format } }, c: [{ row: longKey ? path : ["id"] }] } }
        : { t: "Table", p: { of: { data: 0, path: of },
          columns: { lit: [{ key: longKey ? path.join(".") : "id", label: "", format }] } } }])];
    const pages = pagesFor("user"), answer = nested(read, U);
    assert.equal(pageUserPaths(pages, "rows").count, depth === 32 ? 1 : 0, shape);
    assert.deepEqual(await formatPageUsers(pages, "rows", answer, new Map(), async () => "Name"), nested(read, depth === 32 ? "@Name" : U), shape);
    const mentions = pageMessagePaths(pagesFor("markdown"), "rows");
    assert.equal(mentions.count, depth === 32 ? 1 : 0, shape);
    assert.deepEqual([...pageMentionIds(nested(read, `<@${U}>`), mentions).users], depth === 32 ? [U] : [], shape);
  }
  // The generic trie builder also refuses callers' long paths, without inspecting their parts.
  const long = Array<string>(8_000).fill("a");
  Object.defineProperty(long, Symbol.iterator, { value: () => { assert.fail("must check length before insertion"); } });
  assert.equal(pagePaths([{ path: long, value: true }]).count, 0);
});

test("security 5: a Window's 32-part limit includes each opener prefix", () => {
  const of = Array<string>(30).fill("a");
  const pages = [stored([
    { t: "List", p: { of: { data: 0, path: of }, opens: { lit: "w" } } },
    { t: "List", p: { of: { data: 0, path: ["short"] }, opens: { lit: "w" } } },
    { t: "Window", p: { id: { lit: "w" } }, row: { t: "Text", p: { format: { lit: "markdown" } }, c: [{ row: ["id"] }, { row: ["nested", "id"] }] } },
  ])];
  const paths = pageMessagePaths(pages, "rows");
  // A Window is attached whole under each opener: its 33-part read under the long opener is counted but never read.
  assert.equal(paths.count, 4);
  assert.equal(paths.depth, PAGE_NAME_DEPTH + 1);
  const answer = { ...nested(of, [{ id: `<@${U}>`, nested: { id: `<@${V}>` } }]) as object, short: [{ nested: { id: `<@${W}>` } }] };
  assert.deepEqual([...pageMentionIds(answer, paths).users], [U, W], "the walk stops at 32 parts, and the shared Window never changes");
  const window = new PagePathBuilder<boolean>();
  window.add(["id"], true); window.add(["nested", "id"], true);
  const result = new PagePathBuilder<boolean>();
  result.attach(Array<string>(33).fill("a"), window.root);
  result.attach(Array<string>(32).fill("a"), window.root);
  assert.equal(result.root.children.size, 0, "refused prefixes and suffixes never leave empty branches");
  result.attach([...of, PAGE_EACH], window.root);
  result.add([...of, PAGE_EACH, "other"], true);
  result.attach(["short", PAGE_EACH], window.root);
  assert.equal(window.root.count, 2);
  assert.equal(result.root.count, 5);
  assert.equal(result.root.depth, PAGE_NAME_DEPTH + 1);
});

test("security 5: a 2,500-deep answer and even an unchecked deep trie never overflow the walk", async () => {
  const path = Array<string>(2_500).fill("a"), answer = nested(path, `<@${V}>`);
  assert.ok(JSON.stringify(answer).length < 64_000);
  // Bypass the builder to test the walk's own depth guard, independently of the construction bound.
  let deep: PagePaths<"markdown"> = { values: new Set(["markdown"]), children: new Map(), count: 1, depth: 0 };
  for (let i = 0; i < path.length; i++) deep = { values: new Set(), children: new Map([["a", deep]]), count: 1, depth: deep.depth + 1 };
  assert.deepEqual([...pageMentionIds(answer, deep).users], []);
  let visited = 0;
  assert.equal(walkPagePaths(answer, deep, value => { visited++; return value; }), answer);
  assert.equal(visited, 0);
  const pages = [stored([{ t: "Text", p: { format: { lit: "user" } }, c: [{ data: 0, path }] }])];
  const people = nested(path, V);
  assert.equal(await formatPageUsers(pages, "rows", people, new Map(), async () => { assert.fail("no deep lookup"); }), people);

  // The same response goes through data() without a non-ApiError escaping its per-fetch handling.
  const G = "100000000000000001";
  const bots = { setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => ({ version: 1, manifest: { ui: { data: { rows: { access: "owner" } }, methods: {} } }, pages, config: {}, guild: { id: G, name: "Server" } }),
    runPage: async () => ({ ok: true, result: people }) };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: "owner", guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  const result = await routes.data({ id: "depth-session", user: { id: U, name: "Owner", avatarUrl: null } }, "bot", {
    guild: G, preview: false, version: 1, fetches: [{ name: "rows", args: {} }],
  });
  assert.equal(result[0]?.ok, true);
  if (result[0]?.ok) assert.equal(result[0].value, people);
});

test("security 6: openers at every depth 1 to 31 over one Window of 31-part reads keep nothing and cost nothing", async t => {
  for (const count of [1, 3, 10]) {
    // The review's shape (security-6.md): before Windows were attached whole, each opener depth rebuilt the Window's
    // trie cut to fit, 516 ms over 10 pages while keeping no path at all.
    const deep = (n: number) => range(n).map(() => "o").join(".");
    const reads = range(430).map(i => `{row.${range(30).map(() => "k").join(".")}.r${i}}`).join("");
    const pages = compile(range(count).map(() => range(31).map(d => `<Table of={bot.data("rows").${deep(d + 1)}} opens="w" columns={[{ key: "id", label: "Id" }]} />`).join("")
      + `<Window id="w" title="Row">{(row) => <Section><Text format="markdown">${reads}</Text></Section>}</Window>`));
    await measured(t, `${count} pages, 31 opener depths × 430 deep reads`, () => {
      const paths = pageMessagePaths(pages, "rows");
      assert.ok(paths.count <= PAGE_NAME_PATHS);
      pageMentionIds({ o: [{ k: [] }] }, paths);
    });
  }
});


test("security 7: thirty fetched names share each tree's Window and retain less than 100 MB", async t => {
  const names = range(30).map(i => `n${i}`);
  const pages = compile(range(10).map(p => names.map(name => `<Table of={bot.data("${name}").o} opens="w" columns={[{key:"n",label:"N"}]} />`).join("")
    + `<Window id="w" title="Row">{(row) => <Section><Text format="markdown">${range(440).map(i => `{row.k${p}_${i}${".a".repeat(28)}.z}`).join("")}</Text></Section>}</Window>`), names);
  await measured(t, "ten pages × thirty fetched names × 440 deep Window reads", () => {
    const tries = names.map(name => pageMessagePaths(pages, name));
    const first = tries[0]!.children.get("o")!.children.get(PAGE_EACH)!.children.get("k0_0");
    assert.ok(first);
    for (const paths of tries) {
      assert.equal(paths.children.get("o")!.children.get(PAGE_EACH)!.children.get("k0_0"), first, "all names share the Window suffix");
      assert.deepEqual([...pageMentionIds({ o: [nested(["k0_0", ...Array<string>(28).fill("a"), "z"], `<@${U}>`)] }, paths).users], [U]);
    }
    assert.ok(pageNameCache.nodes <= PAGE_NAME_CACHE_NODES);
  }, true);
});

test("security 7: twenty-nine names with no Window opener do not build Window tries", async t => {
  const names = ["rows", ...range(29).map(i => `n${i}`)];
  const pages = compile(range(10).map(p => range(31).map(d => `<Table of={bot.data("rows")${".o".repeat(d + 1)}} opens="w" columns={[{key:"n",label:"N"}]} />`).join("")
    + `<Window id="w" title="Row">{(row) => <Section><Text format="markdown">${range(430).map(i => `{row.k${p}_${i}${".a".repeat(30)}}`).join("")}</Text></Section>}</Window>`), names);
  await measured(t, "ten pages × twenty-nine names without openers", () => {
    for (const name of names.slice(1)) assert.equal(pageMessagePaths(pages, name).count, 0);
    for (const tree of pages) {
      const window = tree.root.c!.find(child => "t" in child && child.t === "Window")!;
      assert.equal(pageNameCache.get(window, "window"), undefined, "unopened Windows are never built");
    }
  });
});

test("security 7: identical Windows under thirty prefixes charge their merge visits", async t => {
  for (const depth of [30, 32]) {
    const pages = compile(range(10).map(() => range(30).flatMap(p => range(4).map(w => `<Table of={bot.data("rows").p${p}} opens="w${w}" columns={[{key:"n",label:"N"}]} />`)).join("")
      + range(4).map(w => `<Window id="w${w}" title="Row">{(row) => <Section><Text format="markdown">${range(46).map(i => `{row.k${i}${".a".repeat(depth - 1)}}`).join("")}</Text></Section>}</Window>`).join("")));
    await measured(t, `ten pages × thirty prefixes × four identical ${depth}-part Windows`, () => {
      const paths = pageMessagePaths(pages, "rows");
      assert.ok(paths.count > 0 && paths.count < 30 * 46, "merge work stops before the path cap fills");
      assert.deepEqual([...pageMentionIds({ p0: [nested(["k0", ...Array<string>(depth - 1).fill("a")], `<@${U}>`)] }, paths).users], depth === 30 ? [U] : []);
    });
  }
});

test("security 7: 150 stored Windows cannot chain into an unbounded merge", async t => {
  const prefix = Array<string>(31).fill("a");
  const pages = [stored([{ t: "Text", p: { format: { lit: "markdown" } }, c: range(1900).map(i => ({ data: 0, path: [`k${i}`] })) }]), stored([
    { t: "Table", p: { of: { data: 0, path: prefix }, opens: { lit: "w0" } } },
    ...range(150).map(i => ({ t: "Window", p: { id: { lit: `w${i}` } }, row: { t: "Section", c: [
      { t: "Text", p: { format: { lit: "markdown" } }, c: [{ row: [] }] },
      { t: "Table", p: { of: { row: prefix }, opens: { lit: `w${i + 1}` } } },
    ] } } as PageNode)),
  ])];
  await measured(t, "150 stored Window chain after 1,900 reads", () => {
    const paths = pageMessagePaths(pages, "rows");
    assert.ok(paths.depth <= 2 * PAGE_NAME_DEPTH);
    assert.deepEqual([...pageMentionIds(nested([...prefix, PAGE_EACH], `<@${U}>`), paths).users], [U]);
  });
  // Also harden the generic merge against an unchecked source, independent of the page traversal rule.
  let deep: PagePaths<boolean> = pagePaths([{ path: [], value: true }]);
  for (let i = 0; i < 5000; i++) deep = { values: new Set(), children: new Map([["a", deep]]), count: 1, depth: deep.depth + 1 };
  await measured(t, "unchecked 5,000-part source attach", () => {
    const builder = new PagePathBuilder<boolean>();
    builder.attach([], deep); builder.attach([], deep);
    assert.ok(builder.root.depth <= 2 * PAGE_NAME_DEPTH);
    assert.equal(builder.root.count, 0);
  });
});

test("security 7: allocations, copies and duplicate merges all exhaust the build budget", () => {
  const deep = new PagePathBuilder<boolean>();
  for (let i = 0; i < PAGE_NAME_PATHS; i++) deep.add([`p${i}`, ...Array<string>(31).fill("a")], true);
  assert.ok(deep.full && deep.root.count < PAGE_NAME_PATHS);
  const suffix = [...Array<string>(30).fill("a"), "id"];
  const window = pagePaths([{ path: suffix, value: true }]), copies = new PagePathBuilder<boolean>();
  for (let i = 0; i < PAGE_NAME_PATHS && !copies.full; i++) {
    copies.attach([`p${i}`], window);
    copies.add([`p${i}`, ...suffix.slice(0, -1), "extra"], true);
  }
  assert.ok(copies.full && copies.root.count < PAGE_NAME_PATHS, "copying shared prefixes consumes the allocation budget");
  assert.equal(window.count, 1);
  const seen: unknown[] = [];
  walkPagePaths(nested(suffix, "original"), window, value => { seen.push(value); return value; });
  assert.deepEqual(seen, ["original"], "budget cuts never change a shared source");
  const shared = pagePaths([{ path: ["a"], value: true }]);
  const result = new PagePathBuilder<boolean>();
  for (let i = 0; i < PAGE_NAME_NODES; i++) result.attach(["prefix"], shared);
  assert.ok(result.full);
  assert.equal(result.root.count, 1, "zero-growth visits still consume work");
  result.add(["later"], true);
  assert.equal(result.root.children.has("later"), false);
  assert.equal(shared.count, 1);
});

test("security 7: the cache counts shared suffixes once and evicts least recently used roots", () => {
  const cache = new PagePathCache(7), owner = {};
  const shared = pagePaths([{ path: ["id"], value: true }]); // two nodes
  const roots = range(3).map(() => {
    const builder = new PagePathBuilder<boolean>(); builder.attach(["rows", PAGE_EACH], shared); return builder.root;
  });
  cache.set(owner, "a", roots[0]!); cache.set(owner, "b", roots[1]!);
  assert.equal(cache.nodes, 6, "two prefixes plus one shared Window");
  assert.equal(cache.get(owner, "a"), roots[0]);
  cache.set(owner, "c", roots[2]!);
  assert.equal(cache.get(owner, "b"), undefined);
  assert.equal(cache.get(owner, "a"), roots[0]);
  assert.equal(cache.get(owner, "c"), roots[2]);
  assert.equal(cache.nodes, 6, "eviction leaves shared nodes alive");
  cache.set(owner, "a", pagePaths([{ path: [], value: false }]));
  assert.equal(cache.nodes, 5, "replacing a root releases its edges");
});

test("security 7: live views cannot pin evicted message or user tries, and a later fetch still names", async t => {
  const routes = new PageRoutes({ setPageAuthorizer() {} } as any, {} as any);
  const views = range(6).map(p => {
    const keys = range(400).map(i => `k${p}_${i}.${"a.".repeat(28)}id`);
    const pages = [oldTable(keys, "markdown"), oldTable(keys, "user")];
    return (routes as any).view("bot", true, { version: p, pages, manifest: { ui: { data: { rows: { access: "owner" } } }, config: {} } }, "owner") as { pages: PageTree[] };
  });
  const oldest = views[0]!.pages;
  const firstMessage = pageMessagePaths(oldest, "rows"), firstUser = pageUserPaths(oldest, "rows");
  await measured(t, "six live views exceed the shared node cache budget", () => {
    for (const view of views.slice(1)) {
      pageMessagePaths(view.pages, "rows"); pageUserPaths(view.pages, "rows");
      assert.ok(pageNameCache.nodes <= PAGE_NAME_CACHE_NODES);
    }
    assert.equal(pageNameCache.get(oldest, "message:rows"), undefined);
    assert.equal(pageNameCache.get(oldest, "user:rows"), undefined);
  });
  assert.notEqual(pageMessagePaths(oldest, "rows"), firstMessage);
  assert.notEqual(pageUserPaths(oldest, "rows"), firstUser);
  const path = ["k0_0", ...Array<string>(28).fill("a"), "id"];
  assert.deepEqual([...pageMentionIds({ rows: [nested(path, `<@${U}>`)] }, pageMessagePaths(oldest, "rows")).users], [U]);
  assert.deepEqual(await formatPageUsers(oldest, "rows", { rows: [nested(path, U)] }, new Map(), async () => "Name"), { rows: [nested(path, "@Name")] });
});
