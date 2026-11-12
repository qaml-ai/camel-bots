import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { PAGE_EACH, PAGE_NAME_FIELDS, PAGE_NAME_DEPTH, PAGE_NAME_STEPS, pageNames, pageNameBudget, walkPagePaths, type PageNamePath } from "../src/api/page-paths.ts";
import { PAGE_NAME_LIMIT, pageNameFields } from "../src/shared/pages/name-paths.ts";
import { compilePage } from "../src/shared/pages/compile.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import { compilePages } from "../src/api/pages.ts";
import { offeredFields, pageBoundedArgs, pageFieldValues, pageMentionIds, pageMessagePaths, pageNormalizedArgs, pageVisibleArgs } from "../src/api/page-fields.ts";
import { PAGE_ARGS_BYTES, PAGE_VIEW_BYTES, PAGE_VIEW_IDLE_MS, PageRoutes } from "../src/api/page-routes.ts";
import { formatPageUsers, formatPageTreeUsers, pageUserPaths } from "../src/api/page-users.ts";
import type { BotManifest } from "../src/types.ts";

const U = "300000000000000001", V = "300000000000000002", W = "300000000000000003", G = "100000000000000001";
const range = (length: number) => Array.from({ length }, (_, i) => i);
const page = (body: string) => `import { Page, Table, List, Window, Section, Text, Stat, Message, Form, Field, FieldList, bot, config } from "@camel/ui"; export default <Page title="Test" access="member">${body}</Page>`;
const compile = (bodies: string[], names = ["rows"]) => {
  const result = compilePages(Object.fromEntries(bodies.map((body, i) => [`ui/p${i}.tsx`, page(body)])), {
    ui: { data: Object.fromEntries(names.map(name => [name, { access: "member" }])), methods: { save: { access: "owner" } } },
  } as unknown as BotManifest);
  assert.deepEqual(result.problems, []);
  return result.pages;
};
const stored = (nodes: PageNode[], names = ["rows"]): PageTree => ({ v: 1, id: "old", title: { lit: "Old" }, access: "member", refresh: "off",
  data: names.map(name => ({ name, args: {} })), methods: [], configKeys: [], sourceHash: "old", root: { t: "Page", c: nodes } });
const text = (path: string[], format = "markdown", data = 0): PageNode => ({ t: "Text", p: { format: { lit: format } }, c: [{ data, path }] });
const table = (of: Array<string | number>, keys: string[], format = "markdown", opens?: string, data = 0): PageNode => ({ t: "Table", p: {
  of: { data, path: of }, columns: { lit: keys.map(key => ({ key, label: "", format })) }, ...(opens ? { opens: { lit: opens } } : {}),
} });
const window = (paths: string[][], id = "w"): PageNode => ({ t: "Window", p: { id: { lit: id } }, row: {
  t: "Text", p: { format: { lit: "markdown" } }, c: paths.map(row => ({ row })),
} });
const nested = (path: PageNamePath, value: unknown): unknown => {
  for (let i = path.length - 1; i >= 0; i--) value = path[i] === PAGE_EACH ? [value] : { [String(path[i])]: value };
  return value;
};
const refusal = (t: TestContext, label: string, body: string, code: string) => {
  const result = compilePage("ui/index.tsx", page(body));
  assert.equal(result.ok, false, label);
  if (result.ok) return;
  const problem = result.problems.find(problem => problem.code === code);
  assert.ok(problem, `${label}: ${JSON.stringify(result.problems)}`);
  if (code.startsWith("name_")) assert.equal(problem.message, PAGE_NAME_LIMIT);
  assert.ok(problem.part);
  t.diagnostic(`${label}: ${problem.code} (${problem.part}): ${problem.message}`);
};

// Review shapes use stored trees too: releases do not pass through today's compiler.
function reviewShapes(): Array<[string, PageTree[]]> {
  const stars = range(11).flatMap(d => range(7).map(i => `${"*.".repeat(d)}${i}`));
  const deep = (n: number) => Array<string>(n).fill("a");
  const names = range(30).map(i => `n${i}`);
  const copies = (make: (p: number) => PageTree, n = 10) => range(n).map(p => ({ ...make(p), id: `p${p}`, sourceHash: `p${p}` }));
  return [
    ["security 3: wildcard depth × numeric leaves", [stored([table(["rows"], stars)])]],
    ["security 4: wildcard-index chains and 1,200 columns", copies(p => stored([
      ...range(14).map(d => table(["x", ...Array<number>(d).fill(0)], range(7).map(String))),
      table(["x", ...Array<number>(13).fill(0)], range(1200).map(i => `k${p}_${i}`)),
    ]), 4)],
    ["security 4: 800 columns beside 800 indices", copies(p => stored([
      table(["x"], range(800).map(i => `k${p}_${i}`)),
      { t: "Text", p: { format: { lit: "markdown" } }, c: range(800).map(i => ({ data: 0, path: ["x", i] })) },
    ]))],
    ["security 4: old literal-star user paths", copies(() => stored([table(["rows"], [...stars, ...range(900).map(i => `${"*.".repeat(10)}k${i}`)], "user")]), 2)],
    ["security 3: repeated 290 openers × 290 Texts", copies(() => stored([
      ...range(290).map(() => table(["rows"], [], "markdown", "w")),
      { t: "Window", p: { id: { lit: "w" } }, row: { t: "Section", c: range(290).map(() => ({
        t: "Text", p: { format: { lit: "markdown" } }, c: [{ row: ["words"] }],
      })) } },
    ]))],
    ["security 4: 280 openers × 1,500 Window reads", copies(() => stored([
      ...range(280).map(i => table([`r${i}`], [], "markdown", "w")), window(range(1500).map(i => [`b${i}`])),
    ]), 3)],
    ...["user", "markdown"].map(format => [`security 5: 8,000-part of × 700 ${format} columns`, copies(() => stored([table(deep(8000), range(700).map(i => `k${i}`), format)]), 3)] as [string, PageTree[]]),
    ["security 6: 31 opener depths × 430 deep reads", copies(() => stored([
      ...range(31).map(d => table(deep(d + 1), [], "markdown", "w")), window(range(430).map(i => [`k${i}`, ...deep(30)])),
    ]))],
    ["security 6: stored Window tables under 31 opener depths", copies(() => stored([
      ...range(31).map(d => table(deep(d + 1), [], "markdown", "w")),
      { t: "Window", p: { id: { lit: "w" } }, row: { t: "Table", p: { of: { row: [] }, columns: {
        lit: range(430).map(i => ({ key: [`k${i}`, ...deep(29)].join("."), label: "", format: "markdown" })),
      } } } },
    ]))],
    ["security 7: 30 names × 440 deep Window reads", copies(() => stored([
      ...names.map((_, i) => table(["o"], [], "markdown", "w", i)), window(range(440).map(i => [`k${i}`, ...deep(29)])),
    ], names))],
    ["security 7: 29 names without openers", copies(() => stored([
      ...range(31).map(d => table(deep(d + 1), [], "markdown", "w")), window(range(430).map(i => [`k${i}`, ...deep(30)])),
    ], names))],
    ...[30, 32].map(depth => [`security 7: identical ${depth}-part Windows under 30 prefixes`, copies(() => stored([
      ...range(30).flatMap(p => range(4).map(w => table([`p${p}`], [], "markdown", `w${w}`))),
      ...range(4).map(w => window(range(46).map(i => [`k${i}`, ...deep(depth - 1)]), `w${w}`)),
    ]))] as [string, PageTree[]]),
    ["security 7: 150 stored Windows cannot chain", [stored([
      table(["rows"], [], "markdown", "w0"), ...range(150).map(i => ({ t: "Window", p: { id: { lit: `w${i}` } }, row: {
        t: "Section", c: [{ t: "Text", p: { format: { lit: "markdown" } }, c: [{ row: ["words"] }] },
          { t: "Table", p: { of: { row: [] }, opens: { lit: `w${i + 1}` } } }],
      } } as PageNode)),
    ])]],
    ["security 7: 1,900 reads before a deep stored Window chain", [
      stored([{ t: "Text", p: { format: { lit: "markdown" } }, c: range(1900).map(i => ({ data: 0, path: [`k${i}`] })) }]),
      { ...stored([table(deep(31), [], "markdown", "w0"), ...range(150).map(i => ({ t: "Window", p: { id: { lit: `w${i}` } }, row: {
        t: "Section", c: [{ t: "Text", p: { format: { lit: "markdown" } }, c: [{ row: [] }] },
          { t: "Table", p: { of: { row: deep(31) }, opens: { lit: `w${i + 1}` } } }],
      } } as PageNode))]), id: "chain" },
    ]],
    ["security 8: two overlapping Windows per name plus deep user columns", copies(p => stored(p < 2 ? [
      ...names.flatMap((_, i) => [table(["o"], [], "markdown", "w1", i), table(["o"], [], "markdown", "w2", i)]),
      ...["w1", "w2"].map(w => window(range(190).map(i => [...deep(28), `${w}_${i}`]), w)),
    ] : [table(["o"], range(650).map(i => [`k${i}`, ...deep(30)].join(".")), "user", undefined, p - 2)], names))],
    ["security 8: 30 ordinary markdown and user tables", [stored(names.map((_, i) => ({ t: "Table", p: {
      of: { data: i, path: ["o"] }, columns: { lit: [{ key: "m", label: "", format: "markdown" }, { key: "u", label: "", format: "user" }] },
    } })), names)]],
  ];
}

// The route fakes still parse stored versions and JSON answers, just as the real loaders do.
function routeHarness(pages: PageTree[], names = ["rows"], answer = (_name: string): unknown => ({ o: [] })) {
  const encoded = JSON.stringify(pages);
  const manifest = { ui: { data: Object.fromEntries(names.map(name => [name, { access: "member" }])), methods: {} } };
  let builds = 0, runs = 0;
  const bots = { setPageAuthorizer() {}, worked: async () => {},
    pageBuild: async () => { builds++; return { version: 1, manifest, pages: JSON.parse(encoded), config: {}, guild: { id: G, name: "Server" } }; },
    runPage: async (_bot: string, _user: string, _build: unknown, event: { name: string }) => { runs++; return { ok: true, result: answer(event.name) }; },
    pageMember: async (_event: unknown, _manifest: unknown, id: string): Promise<string | null> => `Name${id}`,
    pageRoles: async (): Promise<Array<{ id: string; name: string; color: number }>> => [],
    pickerChannels: async (): Promise<Array<{ id: string; name: string; everyoneCanView?: boolean }>> => [],
  };
  const access = { memberGuilds: async () => [{ id: G }], pageRights: async () => ({ rights: "member", guild: { id: G, name: "Server" }, version: 1 }) };
  const routes = new PageRoutes(bots as any, access as any);
  const session = (id = U) => ({ id: `session-${id}`, user: { id, name: "Viewer", avatarUrl: null } });
  const data = (id = U, preview = false) => routes.data(session(id), "bot", {
    guild: G, preview, version: 1, fetches: range(30).map(i => ({ name: names[i % names.length]!, args: {} })),
  });
  return { routes, bots, data, session, counts: () => ({ builds, runs }) };
}
const cpuMs = (before: NodeJS.CpuUsage) => { const used = process.cpuUsage(before); return (used.user + used.system) / 1000; };
/**
 * The least CPU of a few runs, each on a fresh harness: one run's CPU swings with whatever else the machine runs (the
 * full suite runs four files at once), and the least of five is what the work itself costs.
 */
const leastCpu = async (make: () => { data(): Promise<unknown> }, times = 5) => {
  let least = Infinity;
  for (let i = 0; i < times; i++) {
    const harness = make();
    globalThis.gc?.();
    const before = process.cpuUsage(); await harness.data(); least = Math.min(least, cpuMs(before));
  }
  return least;
};

// Keep author refusals explicit: a high-cardinality page must never silently compile with fewer name fields.
test("compiler refuses the review's large name shapes with a code, part and remedy", t => {
  const cols = (n: number, format = "markdown", key = (i: number) => `k${i}`) => range(n).map(i => `{key:"${key(i)}",label:"",format:"${format}"}`).join(",");
  refusal(t, "security 3, literal wildcard column", '<Table of={bot.data("rows")} columns={[{key:"*.0",label:"",format:"user"}]} />', "column_key");
  refusal(t, "security 4, wide columns", `<Table of={bot.data("rows").x} columns={[${cols(800)}]} />`, "name_fields");
  refusal(t, "security 4, Window product", range(280).map(i => `<List of={bot.data("rows").r${i}} opens="w">{(row) => <Text>x</Text>}</List>`).join("")
    + `<Window id="w" title="Row">{(row) => <Text format="markdown">${range(1500).map(i => `{row.b${i}}`).join("")}</Text>}</Window>`, "name_fields");
  refusal(t, "security 5/6, deep of", `<Table of={bot.data("rows")${".a".repeat(8000)}} columns={[${cols(700, "user")}]} />`, "name_depth");
  refusal(t, "security 6, deep Window", range(31).map(d => `<Table of={bot.data("rows")${".o".repeat(d + 1)}} opens="w" columns={[{key:"n",label:"N"}]} />`).join("")
    + `<Window id="w" title="Row">{(row) => <Text format="markdown">${range(430).map(i => `{row.k${i}${".a".repeat(30)}}`).join("")}</Text>}</Window>`, "name_depth");
  refusal(t, "security 7/8, deep user columns", `<Table of={bot.data("rows").o} columns={[${cols(650, "user", i => `k${i}${".a".repeat(30)}`)}]} />`, "name_depth");
});

test("one page's 64 fields span formats, data names, static labels and every Window opener", t => {
  const formats = ["user", "role", "channel", "markdown"];
  const fields = range(64).map(i => `<Text format="${formats[i % 4]}">{bot.data("n${i % 30}").id}</Text>`).join("");
  assert.ok(compilePage("ui/index.tsx", page(fields)).ok);
  refusal(t, "65th field is Message", fields + '<Message of={bot.data("n0").message} />', "name_fields");
  refusal(t, "65th static user label", fields + `<Text format="user">${U}</Text>`, "name_fields");
  const openers = (n: number) => range(n).map(i => `<Table of={bot.data("rows").r${i}} opens="w" columns={[{key:"n",label:"N"}]} />`).join("");
  const win = '<Window id="w" title="Row">{(row) => <Text format="markdown">{row.a}{row.b}</Text>}</Window>';
  assert.ok(compilePage("ui/index.tsx", page(openers(32) + win)).ok);
  refusal(t, "Window reads counted per opener", openers(33) + win, "name_fields");
  const mixed = stored(range(65).map(i => text([`k${i}`], formats[i % 4]!)));
  assert.equal(pageNameFields(mixed).length, 64);
  assert.equal(pageNameFields(mixed).at(-1)?.path[0], "k63");
  assert.equal(pageUserPaths([mixed], "rows").length, 16);
});

test("kit 2–4 source fixtures and final probe pages compile within the flat budget", t => {
  let checked = 0, most = 0;
  for (const dir of ["", "kit2/", "kit3/", "kit4/"]) {
    const root = new URL(`./fixtures/pages/${dir}`, import.meta.url);
    for (const file of readdirSync(root).filter(file => file.endsWith(".tsx.txt"))) {
      const result = compilePage("ui/index.tsx", readFileSync(new URL(file, root), "utf8"));
      assert.ok(result.ok, `${dir}${file}: ${JSON.stringify(result)}`);
      if (result.ok) { checked++; most = Math.max(most, pageNameFields(result.tree).length); }
    }
  }
  // Final kit-4 probe pages from the brief's probe-bots directory, kept as inputs for this compatibility check.
  const probes = JSON.parse(readFileSync(new URL("./fixtures/page-name-probes.json", import.meta.url), "utf8")) as Array<{ page: string; source: string }>;
  for (const probe of probes) {
    const result = compilePage(probe.page.slice(probe.page.indexOf("ui/")), probe.source);
    assert.ok(result.ok, `${probe.page}: ${JSON.stringify(result)}`);
    if (result.ok) most = Math.max(most, pageNameFields(result.tree).length);
  }
  t.diagnostic(`${checked} fixture pages and ${probes.length} probe pages compile; largest name-field count: ${most}`);
});

test("16-part direct, column, List and Window paths name; 17-part stored paths keep ids", async t => {
  for (const depth of [16, 17]) for (const shape of ["direct", "column-prefix", "column-key", "row", "row-key", "window"]) {
    const path = Array<string>(shape === "direct" ? depth : depth - 2).fill("a");
    const keyed = shape.endsWith("key"), of = keyed || shape === "window" ? ["rows"] : path;
    const read: PageNamePath = shape === "direct" ? path : keyed || shape === "window" ? ["rows", PAGE_EACH, ...path] : [...path, PAGE_EACH, "id"];
    for (const format of shape === "window" ? ["markdown"] : ["user", "markdown", "role", "channel"]) {
      const nodes: PageNode[] = shape === "direct" ? [text(path, format)] : shape === "window" ? [table(of, [], format, "w"), window([path])]
        : shape.startsWith("row") ? [{ t: "List", p: { of: { data: 0, path: of } }, row: { t: "Text", p: { format: { lit: format } }, c: [{ row: keyed ? path : ["id"] }] } }]
          : [table(of, [keyed ? path.join(".") : "id"], format)];
      const pages = [stored(nodes)], input = nested(read, format === "markdown" ? `<@${U}>` : U);
      assert.equal(pageNames(pages).length, depth === 16 ? 1 : 0, `${shape}/${format}/${depth}`);
      if (format === "user") assert.deepEqual(await formatPageUsers(pages, "rows", input, new Map(), async () => "Name"), nested(read, depth === 16 ? "@Name" : U));
      else {
        const ids = pageMentionIds(input, pageMessagePaths(pages, "rows"));
        assert.deepEqual([...ids[format === "role" ? "roles" : format === "channel" ? "channels" : "users"]], depth === 16 ? [U] : []);
      }
    }
  }
  for (const format of ["user", "role", "channel", "markdown"]) {
    assert.ok(compilePage("ui/index.tsx", page(`<Text format="${format}">{bot.data("rows")${".a".repeat(16)}}</Text>`)).ok);
    refusal(t, `${format} at 17 parts`, `<Text format="${format}">{bot.data("rows")${".a".repeat(17)}}</Text>`, "name_depth");
  }
  const long = Array<string>(8000).fill("a");
  Object.defineProperty(long, Symbol.iterator, { value() { assert.fail("do not copy an overlong prefix"); } });
  assert.equal(pageNameFields(stored([table(long, range(700).map(i => `k${i}`), "user")])).length, 0);
  const deep = nested(Array<string>(2500).fill("a"), U);
  assert.equal(await formatPageUsers([stored([text(Array<string>(2500).fill("a"), "user")])], "rows", deep, new Map(), async () => { assert.fail("no deep lookup"); }), deep);
  const message: any = { content: `<@${V}>`, layout: [] };
  let layout: any = { type: "text", content: `<@${U}>` };
  for (let i = 0; i < 1774; i++) layout = { type: "container", components: [layout] };
  message.layout = [layout];
  assert.deepEqual([...pageMentionIds(message, [[]]).users], [V, U]);
});

test("literal star and 00 fields stay literal; overlapping reads and budget cuts find only a subset", async () => {
  const paths: PageNamePath[] = [["rows", PAGE_EACH, "*"], ["rows", PAGE_EACH, "00"], ["rows", 0, "0"], ["rows", PAGE_EACH, "id"]];
  const answer = { rows: [{ "*": U, "00": V, "0": W, id: U }, [W]] };
  const visit = (limit: number) => {
    const found = new Set<string>(), budget = { remaining: limit };
    for (const path of paths) walkPagePaths(answer, path, budget, (value, position) => found.add(JSON.stringify([position, value])));
    assert.ok(budget.remaining >= 0);
    return found;
  };
  const all = visit(PAGE_NAME_STEPS);
  for (let limit = 0; limit < 100; limit++) for (const value of visit(limit)) assert.ok(all.has(value), `cut ${limit} added ${value}`);
  assert.equal(pageMentionIds([`<@${W}>`], [{ path: ["*"], format: "markdown" }]).users.size, 0);
  assert.equal(pageMentionIds({ "*": `<@${W}>` }, [{ path: [PAGE_EACH], format: "markdown" }]).users.size, 0);
  const pages = [stored([table(["rows"], ["*", "00", "0", "id"], "user")])];
  let lookups = 0;
  const result = await formatPageUsers(pages, "rows", answer, new Map(), async id => { lookups++; return id; });
  assert.deepEqual(result, { rows: [{ "*": `@${U}`, "00": `@${V}`, "0": `@${W}`, id: `@${U}` }, [`@${W}`]] });
  assert.equal(lookups, 3);
  assert.equal((answer.rows[1] as string[])[0], W, "copy on write keeps the handler answer unchanged");
});

test("stored static user labels also stop after the page's first 64 name fields", async () => {
  const ids = range(65).map(i => String(BigInt(U) + BigInt(i)));
  const tree = stored(ids.map(id => ({ t: "Text", p: { format: { lit: "user" } }, c: [{ lit: id }] })));
  let lookups = 0;
  const shown = await formatPageTreeUsers(tree, {}, new Map(), async () => { lookups++; return "Name"; });
  assert.equal(lookups, 64);
  const last = shown.root.c![64] as PageNode;
  assert.deepEqual(last.c, [{ lit: ids[64] }]);
});

test("random cuts across wildcard, numeric, star and 00 paths never add a name", () => {
  let seed = 8;
  const random = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const parts = [PAGE_EACH, "*", "00", "0", "1", "a", "b"] as const;
  const answer = { rows: [{ "*": U, "00": V, "0": W, a: [U, V], b: { "*": W } }, [V, U]] };
  for (let i = 0; i < 400; i++) {
    const paths: PageNamePath[] = range(64).map(() => ["rows", parts[random(parts.length)]!, ...range(random(4)).map(() => parts[random(parts.length)]!)]);
    const walk = (steps: number) => {
      const found = new Set<string>(), budget = { remaining: steps };
      for (const path of paths) walkPagePaths(answer, path, budget, (value, position) => {
        if (typeof value === "string") found.add(JSON.stringify([position, value]));
      });
      return found;
    };
    const full = walk(PAGE_NAME_STEPS);
    for (let cut = 0; cut < 6; cut++) for (const found of walk(random(200))) assert.ok(full.has(found));
  }
});

test("one shared budget bounds every walk, including repeated long markdown and role strings", () => {
  const budget = pageNameBudget();
  let visits = 0;
  const rows = Array(32_000).fill(U);
  for (let i = 0; i < 30; i++) walkPagePaths(rows, [PAGE_EACH], budget, () => visits++);
  assert.equal(budget.remaining, 0);
  assert.ok(visits < PAGE_NAME_STEPS);
  const textBudget = pageNameBudget();
  const ids = pageMentionIds({ words: "x".repeat(60_000) + `<@${U}>` }, range(64).map(() => ({ path: ["words"], format: "markdown" as const })), textBudget);
  assert.equal(textBudget.remaining, 0);
  assert.equal(ids.users.size, 0, "no mention outside the scanned prefix");
});

test("security 3–8: every stored shape stays at 64 short paths per page", t => {
  for (const [label, pages] of reviewShapes()) {
    const before = process.cpuUsage();
    const fields = pageNames(pages);
    assert.ok(fields.length <= Math.min(10, pages.length) * PAGE_NAME_FIELDS, label);
    assert.ok(fields.every(field => field.path.length <= PAGE_NAME_DEPTH), label);
    t.diagnostic(`${label}: ${fields.length} kept paths; ${cpuMs(before).toFixed(2)} ms CPU to prepare`);
  }
});

test("security 3–8: whole 30-fetch routes spend under 100 ms CPU on names", async t => {
  const answers = [JSON.stringify({ o: [{ u: U }, ...Array(31_970).fill(0)] }), JSON.stringify({ o: range(21_000).map(() => ({})), rows: [{ id: U }] })];
  for (const [label, pages] of reviewShapes()) {
    const names = [...new Set(pages.flatMap(tree => tree.data.map(fetch => fetch.name)))];
    const plain = structuredClone(pages);
    const noNames = (node: PageNode) => {
      if (node.t === "Message") node.t = "Text";
      if (node.p?.format) node.p.format = { lit: "number" };
      const columns = node.p?.columns;
      if (columns && "lit" in columns && Array.isArray(columns.lit)) for (const column of columns.lit) {
        if (column && typeof column === "object" && !Array.isArray(column)) column.format = "number";
      }
      for (const child of node.c ?? []) if ("t" in child) noNames(child);
      if (node.row) noNames(node.row);
    };
    for (const tree of plain) noNames(tree.root);
    for (const json of answers) {
      const named = routeHarness(pages, names, () => JSON.parse(json));
      const results = await named.data();
      assert.ok(results.every(result => result.ok), label);
      assert.deepEqual(named.counts(), { builds: 1, runs: 30 });
      const plainMs = await leastCpu(() => routeHarness(plain, names, () => JSON.parse(json)));
      const namedMs = await leastCpu(() => routeHarness(pages, names, () => JSON.parse(json)));
      const added = Math.max(0, namedMs - plainMs);
      t.diagnostic(`${label}: 30 fetches ${namedMs.toFixed(2)} ms CPU, baseline ${plainMs.toFixed(2)}, names ${added.toFixed(2)}`);
      assert.ok(added < 100, `${label}: name work added ${added.toFixed(2)} ms CPU`);
    }
  }
});

test("30 fetches with deep, dense user positions stay within 100 ms CPU for names", async t => {
  const names = range(30).map(i => `n${i}`), prefix = Array<string>(15).fill("a");
  const nodes: PageNode[] = names.map((_, data) => ({ t: "List", p: { of: { data, path: prefix } }, row: {
    t: "Text", p: { format: { lit: "user" } }, c: [{ row: [] }],
  } }));
  const pages = [stored(nodes, names)], plain = structuredClone(pages);
  for (const node of plain[0]!.root.c as PageNode[]) node.row!.p!.format = { lit: "number" };
  const json = JSON.stringify(nested(prefix, Array(3000).fill(U)));
  assert.ok(json.length < 64_000);
  const answers = await routeHarness(pages, names, () => JSON.parse(json)).data();
  assert.ok(answers.every(answer => answer.ok));
  const plainMs = await leastCpu(() => routeHarness(plain, names, () => JSON.parse(json)));
  const namedMs = await leastCpu(() => routeHarness(pages, names, () => JSON.parse(json)));
  t.diagnostic(`dense 16-part positions: ${namedMs.toFixed(2)} ms CPU, baseline ${plainMs.toFixed(2)}, names ${(namedMs - plainMs).toFixed(2)}`);
  assert.ok(namedMs - plainMs < 100);
});

test("security 8: a waiting viewer retains under 20 MB, including completed fetches", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  const names = range(30).map(i => `n${i}`);
  // Review 8's ten large stored pages, with three surviving short user reads on each page so all 30 fetches wait.
  const pages = range(10).map(p => ({ ...stored([
    ...range(3).map(i => text(["u"], "user", p * 3 + i)),
    table(["o"], range(610).map(i => `k${i}${".a".repeat(30)}`), "user", undefined, p * 3),
  ], names), id: `p${p}` }));
  const json = JSON.stringify({ u: U, filler: range(20_900).map(() => ({})) });
  assert.ok(json.length < 64_000);
  for (const viewers of [1, 4]) for (const namingFetches of [1, 30]) {
    const harness = routeHarness(pages, names, name => {
      const answer = JSON.parse(json);
      answer.u = Number(name.slice(1)) < namingFetches ? String(BigInt(U) + BigInt(name.slice(1))) : "already named";
      return answer;
    });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started = 0;
    harness.bots.pageMember = async () => { started++; await gate; return "Name"; };
    // Warm the stable view before the baseline. Builds for requests still parse their stored trees once each.
    await (harness.routes as any).load(harness.session(), "bot", { guild: G, preview: false });
    globalThis.gc(); const before = process.memoryUsage().heapUsed;
    const pending = range(viewers).map(i => harness.data(String(BigInt(U) + BigInt(i))));
    try {
      await tick(); await tick();
      assert.equal(harness.counts().runs, viewers * 30);
      assert.ok(started >= viewers);
      globalThis.gc(); const bytes = process.memoryUsage().heapUsed - before;
      t.diagnostic(`${viewers} waiting viewers, ${namingFetches} naming fetches: ${(bytes / viewers / 1_000_000).toFixed(2)} MB each`);
      assert.ok(bytes / viewers < 20_000_000, `retained ${bytes / viewers} bytes per viewer`);
    } finally { release(); }
    const results = await Promise.all(pending);
    assert.ok(results.every(batch => batch.every(answer => answer.ok)));
  }
});

test("view cache is LRU, bounded by tree JSON bytes, and drops idle entries", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const routes: any = new PageRoutes({ setPageAuthorizer() {} } as any, {} as any);
  const build = (version: number) => ({ version, config: {}, manifest: {}, pages: range(10).map(i => ({ ...stored([
    { t: "Text", c: [{ lit: "x".repeat(58_000) }] },
  ]), id: `p${i}` })) });
  const firstBuild = build(0), first = routes.view("bot", false, firstBuild, "owner");
  const second = routes.view("bot", false, build(1), "owner");
  for (let i = 2; i < 30; i++) {
    t.mock.timers.tick(1);
    assert.equal(routes.view("bot", false, firstBuild, "owner"), first);
    routes.view("bot", false, build(i), "owner");
    assert.ok(routes.viewBytes <= PAGE_VIEW_BYTES);
    assert.equal(routes.viewBytes, [...routes.views.values()].reduce((sum: number, view: any) => sum + view.bytes, 0));
  }
  assert.ok([...routes.views.values()].includes(first), "recently read entry survives");
  assert.ok(![...routes.views.values()].includes(second), "least recent entry was evicted");
  t.mock.timers.tick(PAGE_VIEW_IDLE_MS + 1);
  assert.equal(routes.views.size, 0, "idle timer drops entries without another request");
  assert.equal(routes.viewBytes, 0);
});

test("preview data builds once per request and shares neither builds nor names across viewers", async () => {
  const harness = routeHarness([stored([text(["u"], "user")])], ["rows"], () => ({ u: U }));
  harness.bots.pageMember = async (event: any) => event.call.user.id;
  const load = harness.bots.pageBuild;
  let compiles = 0;
  harness.bots.pageBuild = async () => {
    compiles++;
    const pages = compile(['<Text format="user">{bot.data("rows").u}</Text>']);
    return { ...await load(), pages };
  };
  const a = await harness.data(U, true);
  assert.deepEqual(harness.counts(), { builds: 1, runs: 30 });
  const b = await harness.data(V, true);
  assert.deepEqual(harness.counts(), { builds: 2, runs: 60 });
  assert.ok(a.every(answer => answer.ok && answer.value.u === `@${U}`));
  assert.ok(b.every(answer => answer.ok && answer.value.u === `@${V}`));
  await harness.data(U, true);
  assert.equal(harness.counts().builds, 3, "another request builds again even for the same viewer");
  assert.equal(compiles, 3);
});

test("concurrent requests keep names scoped to each viewer", async () => {
  const harness = routeHarness([stored([text(["u"], "user")])], ["rows"], () => ({ u: U }));
  harness.bots.pageMember = async (event: any) => { await tick(); return event.call.user.id; };
  const viewers = range(12).map(i => String(BigInt(U) + BigInt(i)));
  const requests = viewers.flatMap(viewer => [viewer, viewer]);
  const answers = await Promise.all(requests.map(viewer => harness.data(viewer)));
  answers.forEach((batch, i) => assert.ok(batch.every(answer => answer.ok && answer.value.u === `@${requests[i]}`)));
});

test("member channel names still require an explicit everyoneCanView flag", async () => {
  const harness = routeHarness([stored([text(["channels"], "channel")])], ["rows"], () => ({ channels: [U, V, W, "300000000000000004"] }));
  harness.bots.pickerChannels = async () => [
    { id: U, name: "general", everyoneCanView: true }, { id: V, name: "private", everyoneCanView: false }, { id: W, name: "unknown permissions" },
  ];
  const result = await harness.data();
  for (const answer of result) {
    assert.ok(answer.ok);
    if (answer.ok) assert.deepEqual(answer.mentions?.channels, { [U]: "general", [V]: null, [W]: null, "300000000000000004": null });
  }
});

test("name sweeps run at most once a second while an exact expiry still renews the budget", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const harness = routeHarness([]), routes: any = harness.routes;
  let scans = 0;
  for (const map of [routes.names, routes.nameBudgets]) {
    const iterator = map[Symbol.iterator].bind(map);
    map[Symbol.iterator] = () => { scans++; return iterator(); };
  }
  const scope = { guild: G, preview: false };
  const names = routes.userNames(harness.session(), "bot", scope, 1);
  for (let i = 0; i < 100; i++) assert.equal(names.allowLookup(), true);
  assert.equal(names.allowLookup(), false);
  for (let i = 0; i < 100; i++) routes.userNames(harness.session(V), "bot", scope, i);
  assert.equal(scans, 2, "one scan of each map");
  t.mock.timers.tick(1000);
  routes.userNames(harness.session(), "bot", scope, 2);
  assert.equal(scans, 4);
  t.mock.timers.tick(59_000);
  assert.equal(routes.userNames(harness.session(), "bot", scope, 3).allowLookup(), true);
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
