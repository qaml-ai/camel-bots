import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { PAGE_EACH, PAGE_NAME_FIELDS, PAGE_NAME_DEPTH, PAGE_NAME_STEPS, PAGE_NAME_POSITIONS, pageNames, pageNameBudget, walkPagePaths, type PageNamePath } from "../src/api/page-paths.ts";
import { PAGE_NAME_LIMIT, pageNameFields } from "../src/shared/pages/name-paths.ts";
import { compilePage } from "../src/shared/pages/compile.ts";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import { compilePages } from "../src/api/pages.ts";
import { offeredFields, pageBoundedArgs, pageFieldValues, pageMentionIds, pageMessagePaths, pageNormalizedArgs, pageVisibleArgs } from "../src/api/page-fields.ts";
import { PAGE_ARGS_BYTES, PAGE_VIEW_BYTES, PAGE_VIEW_IDLE_MS, PageRoutes } from "../src/api/page-routes.ts";
import { formatPageUsers, formatPageTreeUsers, pageUserPaths, preparePageUsers } from "../src/api/page-users.ts";
import { Bots, PAGE_PREVIEW_BUILDS, PAGE_PREVIEW_BUILD_MS, PAGE_PREVIEW_BUILDS_PER_MINUTE } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { ApiError } from "../src/api/http.ts";
import { Versions } from "../src/app/versions.ts";
import { builds, problem } from "../src/runtime/build.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import type { BotManifest, PageEvent } from "../src/types.ts";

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
  if (code === "name_fields" || code === "name_depth") assert.equal(problem.message, PAGE_NAME_LIMIT[code]);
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
  const data = (id = U, preview = false, count = 30) => routes.data(session(id), "bot", {
    guild: G, preview, version: 1, fetches: range(count).map(i => ({ name: names[i % names.length]!, args: {} })),
  });
  return { routes, bots, data, session, counts: () => ({ builds, runs }) };
}
const cpuMs = (before: NodeJS.CpuUsage) => { const used = process.cpuUsage(before); return (used.user + used.system) / 1000; };
/**
 * A full collection, for leastCpu's runs. `npm test` runs node without --expose-gc, so `globalThis.gc?.()` did nothing
 * and each run met whatever garbage the last one left (30 parses of a 21,000-entry answer each). This collector is this
 * file's own: globalThis.gc stays unset, so the memory tests below still skip without the flag.
 */
setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
/**
 * The least CPU of a few runs of a baseline and of the work beside it, each on a fresh harness after a full collection:
 * one run's CPU swings with whatever else the machine runs (the full suite runs four files at once) and with when
 * garbage collection lands, so the two also take turns, each first every other time. Measured one after the other
 * (five baselines, then five of the work) with no collection between, one shape's work came out 144 ms over its
 * baseline on a busy CI runner (2026-11-17: 301 ms against 157) where every other shape's name work was under 45 ms.
 * The least of each is what it costs.
 */
const leastCpu = async (baseline: () => { data(): Promise<unknown> }, work: () => { data(): Promise<unknown> }, times = 6) => {
  const least = [Infinity, Infinity];
  const run = async (which: 0 | 1) => {
    const harness = (which ? work : baseline)();
    collect();
    const before = process.cpuUsage(); await harness.data(); least[which] = Math.min(least[which]!, cpuMs(before));
  };
  for (let i = 0; i < times; i++) for (const which of i % 2 ? [1, 0] as const : [0, 1] as const) await run(which);
  return { baselineMs: least[0]!, workMs: least[1]! };
};
/**
 * How much name work a shape may add over its baseline: half the baseline's CPU, and never under 250 ms (main's flat limit since 1f475e221). Both are
 * the same machine's CPU, so a slower runner moves them together (on 2-core CI runners, 2026-11-24, the most a shape
 * added was 78.65 ms on a 383 ms baseline), while a name pass that grows with the shape still shows.
 */
const nameWorkCap = (baselineMs: number) => Math.max(250, baselineMs / 2);
/** `values` behind a Proxy that counts reads of its entries: work done on what was sent, the same on any machine. */
const countedReads = <T>(values: T[]) => {
  const counter = { reads: 0 };
  const proxy = new Proxy(values, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) counter.reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  return { proxy, counter };
};

// Keep author refusals explicit: a high-cardinality page must never silently compile with fewer name fields.
test("compiler refuses the review's large name shapes with a code, part and remedy", t => {
  assert.deepEqual(PAGE_NAME_LIMIT, {
    name_fields: 'A page shows at most 64 people, roles, channels or mentions by name. A Window counts once for each list that opens it. Return the name from the data handler for the rest, like { name: "…" }, or show the id without format.',
    name_depth: 'A name can be read at most 16 fields deep. Return it nearer the top of the data, like { owner: { name: "…" } }.',
  });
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
  const budget = pageNameBudget(30);
  let visits = 0;
  const rows = Array(32_000).fill(U);
  for (let i = 0; i < 30; i++) walkPagePaths(rows, [PAGE_EACH], budget, () => visits++);
  assert.equal(budget.remaining, 0);
  assert.ok(visits < PAGE_NAME_STEPS);
  const textBudget = pageNameBudget(30);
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
      const { baselineMs: plainMs, workMs: namedMs } = await leastCpu(() => routeHarness(plain, names, () => JSON.parse(json)), () => routeHarness(pages, names, () => JSON.parse(json)));
      const added = Math.max(0, namedMs - plainMs);
      t.diagnostic(`${label}: 30 fetches ${namedMs.toFixed(2)} ms CPU, baseline ${plainMs.toFixed(2)}, names ${added.toFixed(2)}`);
      assert.ok(added < nameWorkCap(plainMs), `${label}: name work added ${added.toFixed(2)} ms CPU on a ${plainMs.toFixed(2)} ms baseline`);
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
  const { baselineMs: plainMs, workMs: namedMs } = await leastCpu(() => routeHarness(plain, names, () => JSON.parse(json)), () => routeHarness(pages, names, () => JSON.parse(json)));
  t.diagnostic(`dense 16-part positions: ${namedMs.toFixed(2)} ms CPU, baseline ${plainMs.toFixed(2)}, names ${(namedMs - plainMs).toFixed(2)}`);
  assert.ok(namedMs - plainMs < nameWorkCap(plainMs), `names added ${(namedMs - plainMs).toFixed(2)} ms CPU on a ${plainMs.toFixed(2)} ms baseline`);
});

const repeatedLists = () => compile([range(64).map(() => `<List of={bot.data("rows")${".a".repeat(15)}}>{(row) => <Text format="user">{row}</Text>}</List>`).join("")]);

test("security 9: identical Lists walk once, overlapping places record once, and request budgets follow tokens", async () => {
  assert.equal(pageNameBudget(1).remaining, 6_000);
  assert.equal(pageNameBudget(2).remaining, 12_000);
  assert.equal(pageNameBudget(30).remaining, PAGE_NAME_STEPS);
  const pages = repeatedLists(), fields = pageNames(pages);
  assert.equal(pageNameFields(pages[0]!).length, 64, "compiler counts each displayed field");
  assert.equal(fields.length, 1, "runtime walks an identical data name, format and path once");
  const raw = nested(Array<string>(15).fill("a"), Array(3000).fill(U));
  for (const tokens of [1, 30]) {
    const budget = pageNameBudget(tokens);
    const prepared = preparePageUsers(fields, "rows", raw, new Map(), async () => "Name", budget);
    assert.ok(prepared.positions.length > 1900 && prepared.positions.length <= PAGE_NAME_POSITIONS);
    assert.equal(new Set(prepared.positions.map(position => JSON.stringify(position.path))).size, prepared.positions.length);
    if (tokens === 30) assert.equal(prepared.positions.length, PAGE_NAME_POSITIONS, "positions also stop a large step budget");
  }
  const overlap = preparePageUsers([
    { name: "rows", format: "user", path: [PAGE_EACH, "u"] },
    { name: "rows", format: "user", path: [0, "u"] },
    { name: "rows", format: "user", path: ["0", "u"] },
  ], "rows", [{ u: U }], new Map(), async () => "Name", pageNameBudget());
  assert.equal(overlap.positions.length, 1);
  const harness = routeHarness(pages, ["rows"], () => raw);
  let recorded = 0;
  const finish = (harness.routes as any).finishNames.bind(harness.routes);
  (harness.routes as any).finishNames = (answer: any) => { recorded += answer.naming?.prepared.positions.length ?? 0; return finish(answer); };
  const answers = await harness.data(U, false, 1);
  assert.ok(answers[0]!.ok);
  assert.ok(recorded > 1900 && recorded <= PAGE_NAME_POSITIONS, `${recorded} positions in one fetch`);
  recorded = 0;
  await harness.data(V);
  assert.equal(recorded, PAGE_NAME_POSITIONS, "all 30 fetches share the position cap");
  assert.equal(JSON.stringify(raw).includes("@Name"), false, "the handler's answer stays unchanged");
});

test("security 9: 60 one-fetch requests waiting on one lookup hold under 60 MB and release their builds", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained memory"); return; }
  const pages = [...repeatedLists(), ...range(9).map(i => ({ ...stored([{ t: "Text", c: [{ lit: "x".repeat(55_000) }] }]), id: `filler${i}` }))];
  const json = JSON.stringify(nested(Array<string>(15).fill("a"), Array(3000).fill(U)));
  const harness = routeHarness(pages, ["rows"], () => JSON.parse(json));
  const load = harness.bots.pageBuild, script = JSON.stringify("s".repeat(4 * 1024 * 1024));
  const builds: WeakRef<object>[] = [];
  harness.bots.pageBuild = async () => {
    const build = { ...await load(), script: JSON.parse(script) };
    builds.push(new WeakRef(build)); return build;
  };
  let release!: () => void, lookups = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  harness.bots.pageMember = async () => { lookups++; await gate; return "Name"; };
  await (harness.routes as any).load(harness.session(), "bot", { guild: G, preview: false });
  builds.length = 0;
  await tick(); globalThis.gc();
  const memory = () => { const { heapUsed, external } = process.memoryUsage(); return heapUsed + external; };
  const before = memory();
  const pending = range(60).map(() => harness.data(U, false, 1));
  try {
    await tick(); await tick();
    assert.equal(harness.counts().runs, 60);
    assert.equal(lookups, 1, "all requests share one pending viewer lookup");
    globalThis.gc();
    const held = memory() - before;
    t.diagnostic(`60 waiting one-fetch requests: ${(held / 1_000_000).toFixed(2)} MB heap + external after GC`);
    assert.ok(held < 60_000_000, `held ${held} bytes`);
    assert.equal(builds.length, 60);
    assert.ok(builds.every(build => build.deref() === undefined), "every request's build is collectable during the lookup");
  } finally { release(); }
  assert.ok((await Promise.all(pending)).every(batch => batch.every(answer => answer.ok)));
});

test("security 9: run, tree and data-bound list titles release their builds while names wait", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to check build collection"); return; }
  for (const route of ["run", "tree", "list"] as const) {
    const page = stored([text(["u"], "user"), { t: "Text", p: { format: { lit: "user" } }, c: [{ lit: U }] }]);
    page.title = { data: 0, path: ["u"] };
    const harness = routeHarness([page], ["rows"], () => ({ u: U }));
    let buildRef: WeakRef<object> | undefined, started = false, release!: () => void;
    const load = harness.bots.pageBuild;
    harness.bots.pageBuild = async () => { const build = await load(); buildRef = new WeakRef(build); return build; };
    const gate = new Promise<void>(resolve => { release = resolve; });
    harness.bots.pageMember = async () => { started = true; await gate; return "Name"; };
    const scope = { guild: G, preview: false };
    const pending = route === "tree" ? harness.routes.tree(harness.session(), "bot", "old", scope, 4)
      : route === "list" ? harness.routes.list(harness.session(), "bot", scope)
      : (harness.routes as any).run(harness.session(), "bot", scope, 1, "data", "rows", {}, "call-id-1");
    try {
      await tick(); await tick(); globalThis.gc();
      assert.ok(started, route);
      assert.ok(buildRef, route);
      assert.equal(buildRef.deref(), undefined, `${route} must not keep its build`);
    } finally { release(); }
    await pending;
  }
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

test("view cache is LRU, counts tree and name-field heap, and drops idle entries", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const routes: any = new PageRoutes({ setPageAuthorizer() {} } as any, {} as any);
  const build = (version: number) => ({ version, config: {}, manifest: {}, pages: range(10).map(i => ({ ...stored([
    // About 4 MB a view as counted (both the build's pages and the viewer's, 8 times their JSON): three fit in 16 MB.
    { t: "Text", c: [{ lit: "x".repeat(25_000) }] }, text(["u"], "user"),
  ]), id: `p${i}` })) });
  const firstBuild = build(0), first = routes.view("bot", false, firstBuild, "owner");
  const trees = Buffer.byteLength(JSON.stringify({ all: first.all, pages: first.pages }));
  assert.ok(first.bytes > 8 * trees, "name fields and keys are counted as well as eight times the tree JSON");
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

test("preview data loads once per batch and never shares names across viewers", async () => {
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
  assert.equal(harness.counts().builds, 3, "each request calls pageBuild; Bots caches only draft compilation");
  assert.equal(compiles, 3);
});

test("security 9: preview routes reuse draft compilation for 30 seconds, with new saves, generations and LRU eviction", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let files = { "ui/index.tsx": page('<Text format="user">{bot.data("rows").u}</Text>') };
  let generation = 1, savedHash = "saved1", compiles = 0;
  const manifest = { ui: { data: { rows: { access: "member", input: { type: "object" } } }, methods: {} } } as BotManifest;
  const bots = new Bots({ db: {}, dispatcher: {}, rest: {}, drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  bots.worked = async (user, bot) => { assert.equal(user, U, "preview authorization still runs for every request"); return { bot, previewGeneration: generation, owner: U }; };
  (bots as any).configGuildChoices = async () => ({ guilds: [{ id: G, name: "Preview" }] });
  bots.pageRevision = async () => ({ generation, savedHash, version: null, pageMadeAt: new Date() });
  bots.bundle = async (_bot, sources) => {
    compiles++;
    const compiled = compilePages(sources!, manifest);
    assert.deepEqual(compiled.problems, []);
    return { ok: true, script: "", manifest, handlers: [], pages: compiled.pages, warnings: [] };
  };
  bots.runPage = async () => ({ ok: true, result: { u: U } }) as any;
  bots.pageMember = async () => "Owner";
  const routes = new PageRoutes(bots, {} as any), session = routeHarness([]).session();
  const scope = { guild: G, preview: true };
  const first = await bots.pageBuild(U, "bot", true, G);
  assert.ok("script" in first, "preview builds keep the cached bundle's script");
  assert.equal(first.script, "");
  const input = { ...scope, version: first.version, fetches: [{ name: "rows", args: {} }] };
  const [a, b, tree, list] = await Promise.all([
    routes.data(session, "bot", input), routes.data(session, "bot", input),
    routes.tree(session, "bot", "index", scope, 4), routes.list(session, "bot", scope),
  ]);
  assert.equal(compiles, 1);
  assert.ok(a[0]!.ok && b[0]!.ok);
  assert.equal(tree.version, first.version);
  assert.ok(list.some(page => page.id === "index"));
  await assert.rejects(bots.pageBuild(V, "bot", true, G));
  assert.equal(compiles, 1, "a cached build never bypasses owner authorization");
  files = { "ui/index.tsx": page('<Text format="user">{bot.data("rows").u}</Text><Text>Saved again</Text>') };
  savedHash = "saved2";
  const saved = await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, 2);
  assert.notEqual(saved.version, first.version);
  savedHash = "saved3";
  await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, 3, "saving while the open draft stays the same changes the key too");
  generation++;
  const reset = await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, 4);
  assert.notEqual(reset.version, saved.version);
  t.mock.timers.tick(PAGE_PREVIEW_BUILD_MS - 1);
  await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, 4);
  t.mock.timers.tick(1);
  assert.equal((bots as any).pagePreviewBuilds.size, 0, "the timer drops idle builds, even after a recent hit");
  await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, 5);
  for (let i = 1; i < PAGE_PREVIEW_BUILDS; i++) await bots.pageBuild(U, `bot${i}`, true, G);
  await bots.pageBuild(U, "bot", true, G); // Touch the oldest before filling the cache again.
  await bots.pageBuild(U, "new-bot", true, G);
  assert.equal((bots as any).pagePreviewBuilds.size, PAGE_PREVIEW_BUILDS);
  const before = compiles;
  await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles, before, "recently read build survives");
  await bots.pageBuild(U, "bot1", true, G);
  assert.equal(compiles, before + 1, "the least recently used build was evicted");
  // A miss reserves its promise before compilation finishes, so simultaneous requests build once.
  generation++;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), bundle = bots.bundle.bind(bots);
  bots.bundle = async (...args) => { await gate; return bundle(...args); };
  const waiting = [bots.pageBuild(U, "bot", true, G), bots.pageBuild(U, "bot", true, G)];
  release(); await Promise.all(waiting);
  assert.equal(compiles, before + 2);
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
    const { proxy: rows, counter } = countedReads(Array(16_000).fill(0));
    const args = { q: rows };
    assert.ok(JSON.stringify(args).length < 32_768);
    counter.reads = 0;
    const start = performance.now();
    const fields = offeredFields(pages, pages, "save");
    assert.equal(offeredFields(pages, pages, "save"), fields, "offerings are cached");
    assert.equal(pageBoundedArgs(fields, args)?.field, "q");
    const cold = performance.now() - start;
    const warmStart = performance.now();
    for (let i = 0; i < 100; i++) assert.equal(pageBoundedArgs(offeredFields(pages, pages, "save"), args)?.field, "q");
    const warm = (performance.now() - warmStart) / 100;
    t.diagnostic(`B2 ${type} cells: cold ${cold.toFixed(2)} ms; cached refusal ${warm.toFixed(3)} ms; ${counter.reads} row reads in 101 refusals`);
    // Counted, not timed: checking 4,250 declared cells against each of 16,000 rows would read the rows 68 million
    // times a call; the refusal reads each row once at most (today none: the list's length refuses it first).
    assert.ok(counter.reads <= 101 * 16_000, `the refusals read the rows ${counter.reads} times`);
    // Only a backstop for runaway work, far from any runner's speed (cold took 36 ms on a sprite, 95 on 2-core CI).
    assert.ok(cold < 2_000 && warm < 20, `method work took cold ${cold} ms, cached ${warm} ms`);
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
  // sends 1,400 dependents: a visibility pass on that reads the 8,000 entries for each of them (11.2 million reads). The
  // select's entries are counted, not timed: the route reads each once (its size check), and the bound refuses the
  // array without reading it, so at most one read an entry means the bound ran before any visibility pass.
  const attacks: Array<[string, (mode: number[]) => Record<string, unknown>, number]> = [
    ["16,300 zeros, cold", mode => ({ mode }), 16_300],
    ["8,000 zeros and 1,400 dependents, warm", mode => ({ ...Object.fromEntries(names.slice(0, 1_400).map(name => [name, 0])), mode }), 8_000],
  ];
  for (const [what, make, length] of attacks) {
    const { proxy, counter } = countedReads(zeros(length));
    const args = make(proxy);
    assert.ok(Buffer.byteLength(JSON.stringify(args)) <= PAGE_ARGS_BYTES, `${what}: under the size cap, so the cap is not what refuses it`);
    counter.reads = 0;
    const start = performance.now();
    await assert.rejects(call(args), (error: any) => error.status === 400 && error.code === "field_invalid" && error.field === "mode" && error.message === "Pick from the list.");
    const ms = performance.now() - start;
    t.diagnostic(`B2 controller attack, ${what}: refused in ${ms.toFixed(2)} ms, ${counter.reads} reads of the select's ${length} entries`);
    assert.ok(counter.reads <= length, `${what}: the select's entries were read ${counter.reads} times`);
    // Only a backstop for runaway work (cold took 24 ms on a sprite, 302 on a 2-core CI runner).
    assert.ok(ms < 2_000, `${what}: controller work took ${ms.toFixed(2)} ms`);
  }
  assert.equal(events.length, 0, "the bot never ran");
  // A bounded value still goes through visibility: a choice the dependents don't show hides them, one they do keeps them.
  assert.deepEqual(await call({ mode: 0, f0_0: "hello" }), { ok: true, result: { mode: 0 } });
  assert.deepEqual(await call({ mode: 1, f0_0: "hello" }), { ok: true, result: { mode: 1, f0_0: "hello" } });
});

function previewBuildHarness(files: Record<string, string>) {
  let compiles = 0;
  const manifest = { ui: { data: { rows: { access: "member", input: { type: "object" } } }, methods: {} } } as BotManifest;
  const bots = new Bots({ db: {}, dispatcher: {}, rest: {}, drafts: { read: async () => ({ files, problems: [], ignored: [] }) } } as any);
  bots.worked = async (_user, bot) => ({ bot, previewGeneration: 1, owner: bot === "other-owner" ? V : U });
  bots.owned = async (_user, bot) => ({ bot, previewGeneration: 1 });
  (bots as any).configGuildChoices = async () => ({ guilds: [{ id: G, name: "Preview" }] });
  bots.pageRevision = async () => ({ generation: 1, savedHash: "saved", version: null, pageMadeAt: new Date() });
  bots.bundle = async (_bot, sources) => {
    compiles++;
    const compiled = compilePages(sources!, manifest), built = { script: "", manifest, handlers: [] };
    return compiled.problems.length ? { ok: false, problems: compiled.problems, built }
      : { ok: true, ...built, pages: compiled.pages, warnings: [] };
  };
  bots.runPage = async () => ({ ok: true, result: {} }) as any;
  return { bots, compiles: () => compiles };
}

test("security 10: 60 previews of a failed draft build once in 30 seconds", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  const files = Object.fromEntries(range(10).map(i => [`ui/p${i}.tsx`, page(`<Text>${"x".repeat(55_000)}</Text>${i === 9 ? "<Nope />" : ""}`)]));
  const { bots, compiles } = previewBuildHarness(files);
  const routes = new PageRoutes(bots, {} as any), session = routeHarness([]).session();
  for (let i = 0; i < 60; i++) {
    const answers = await routes.data(session, "bot", { guild: G, preview: true, version: 1, fetches: [{ name: "rows", args: {} }] });
    assert.ok(!answers[0]!.ok && answers[0].error.code === "invalid_request");
  }
  assert.equal(compiles(), 1);
  // The builder's browserless preview uses the same compilation and preserves its compile errors.
  const evidence = await bots.previewUi(session.user, "bot", {}, { files, problems: [], ignored: [] });
  assert.ok(evidence.compileErrors.length);
  assert.equal(compiles(), 1);
  t.mock.timers.tick(PAGE_PREVIEW_BUILD_MS - 1);
  await assert.rejects(bots.pageBuild(U, "bot", true, G));
  assert.equal(compiles(), 1);
  t.mock.timers.tick(1);
  await assert.rejects(bots.pageBuild(U, "bot", true, G));
  assert.equal(compiles(), 2, "a cache hit does not extend the failure's lifetime");
  files["ui/p9.tsx"] = page("<Text>Fixed</Text>");
  await bots.pageBuild(U, "bot", true, G);
  assert.equal(compiles(), 3, "correcting the draft builds immediately");
});

test("security 10: content errors are cached, but load failures, timeouts and thrown errors retry", async t => {
  for (const summary of ["Invalid source", "The bot does not load", "The check took too long", "unexpected"]) {
    const { bots } = previewBuildHarness({ "bot.ts": "export default { message() {} };" });
    const failure = summary === "unexpected" ? new Error(summary) : problem(summary, "detail without the summary");
    // Exercise Bots.bundle's classification before it discards the BundleError summary.
    const mocked = t.mock.method(builds, "bundleMapped", async () => { throw failure; });
    bots.bundle = Bots.prototype.bundle;
    try {
      await assert.rejects(bots.pageBuild(U, "bot", true, G));
      await assert.rejects(bots.pageBuild(U, "bot", true, G));
      assert.equal(mocked.mock.callCount(), summary === "Invalid source" ? 1 : 2, summary);
    } finally { mocked.mock.restore(); }
  }
});

test("security 10: preview build 31 is limited per owner across bots, with cache hits free", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  takeLimitHits();
  const files = { "ui/index.tsx": page("<Text>Hello</Text>") };
  const { bots, compiles } = previewBuildHarness(files);
  assert.equal(PAGE_PREVIEW_BUILDS_PER_MINUTE, 30);
  for (let i = 0; i < 30; i++) await bots.pageBuild(i % 2 ? U : V, `bot${i}`, true, G);
  assert.equal(compiles(), 30, "collaborators charge the bot's owner too");
  for (let i = 0; i < 60; i++) await bots.pageBuild(U, "bot29", true, G);
  assert.equal(compiles(), 30);
  const limited = (error: any) => error.status === 429 && error.code === "page_rate_limited"
    && error.retryAfterMs === 60_000 && error.retryAfter === 60
    && error.message === "Too many previews at once. Try again in a few seconds.";
  await assert.rejects(bots.pageBuild(U, "bot30", true, G), limited);
  await assert.rejects(bots.previewUi(routeHarness([]).session().user, "bot30", {}, { files, problems: [], ignored: [] }), limited);
  assert.equal(compiles(), 30);
  assert.deepEqual(takeLimitHits().filter(hit => hit.limit === "page_preview_builds"), [
    { limit: "page_preview_builds", bot: "bot30", owner: U, value: 30, n: 2 },
  ]);
  await bots.pageBuild(V, "other-owner", true, G);
  assert.equal(compiles(), 31, "another owner's budget is independent");
  t.mock.timers.tick(59_999);
  const routes = new PageRoutes(bots, {} as any);
  const answers = await routes.data(routeHarness([]).session(), "bot30", {
    guild: G, preview: true, version: 1, fetches: [{ name: "rows", args: {} }],
  });
  assert.ok(!answers[0]!.ok && answers[0].error.status === 429 && answers[0].error.retryAfterMs === 1);
  assert.equal(compiles(), 31, "no early refill before the minute ends");
  t.mock.timers.tick(1);
  // Simultaneous misses count as one build.
  await Promise.all(range(31).map(() => bots.pageBuild(U, "bot30", true, G)));
  assert.equal(compiles(), 32);
});

test("security 10: waiting methods release their builds and refuse a changed version before dispatch", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to check build collection"); return; }
  const pages = compile(['<Form action={bot.method("save")}><Field name="who" label="Who" type="member" /></Form>',
    ...range(9).map(() => `<Text>${"x".repeat(55_000)}</Text>`)]);
  const encoded = JSON.stringify(pages), script = JSON.stringify("s".repeat(4 * 1024 * 1024));
  for (const changed of [false, true]) {
    let version = 1, lookups = 0, runs = 0, release!: () => void;
    const refs: WeakRef<object>[] = [];
    const gate = new Promise<void>(resolve => { release = resolve; });
    const bots = { setPageAuthorizer() {},
      pageBuild: async () => {
        const build = { version, script: JSON.parse(script), pages: JSON.parse(encoded), config: {}, guild: { id: G, name: "Server" },
          manifest: { ui: { data: {}, methods: { save: { access: "owner" } } } } };
        refs.push(new WeakRef(build)); return build;
      },
      pageMember: async () => { lookups++; await gate; return "Name"; },
      runPage: async (_bot: string, _user: string, build: any, event: any) => {
        runs++; assert.equal(build, undefined); assert.equal(event.version, version); return { ok: true, result: event.args };
      },
    };
    const access = { pageRights: async () => ({ rights: "owner", version, guild: { id: G, name: "Server" } }) };
    const routes = new PageRoutes(bots as any, access as any), session = routeHarness([]).session();
    const pending = range(30).map(i => routes.call(session, "bot", { guild: G, preview: false, version: 1,
      id: `waiting-call-${i}`, method: "save", args: { who: String(BigInt(U) + BigInt(i)) } }).then(
      answer => ({ ok: true as const, answer }), error => ({ ok: false as const, error })));
    try {
      await tick(); await tick();
      assert.equal(lookups, 30, "all calls reach their member check under the real 60-token guard");
      globalThis.gc();
      assert.equal(refs.length, 30);
      assert.ok(refs.every(ref => ref.deref() === undefined), "no waiting method keeps its build");
      assert.equal(runs, 0);
      if (changed) version = 2;
    } finally { release(); }
    const answers = await Promise.all(pending);
    assert.equal(refs.length, 30, "live methods recheck the release pointer without reloading the build");
    assert.equal(runs, changed ? 0 : 30);
    for (const answer of answers) {
      if (changed) assert.ok(!answer.ok && answer.error.status === 409 && answer.error.code === "version_changed");
      else assert.ok(answer.ok);
    }
  }
});

test("security 10: one fetch names a mention after 4,000 characters of embed text", async () => {
  const raw = { message: { embeds: [{ description: `${"x".repeat(4000)}<@${U}>` }] } };
  const harness = routeHarness(compile(['<Message of={bot.data("rows").message} />']), ["rows"], () => raw);
  const answers = await harness.data(U, false, 1);
  assert.ok(answers[0]!.ok);
  assert.equal(answers[0].mentions?.users?.[U], `Name${U}`);
  assert.deepEqual(answers[0].value, raw, "mentions are named separately from the message text");
});

test("security 10: picker waits recheck live and preview revisions and reject changes", async () => {
  const pages = compile(['<Form action={bot.method("save")}><Field name="where" label="Where" type="channel" /></Form>']);
  for (const change of ["none", "live-version", "preview-version", "saved-hash", "generation"] as const) {
    const preview = change !== "live-version";
    let version = 1, generation = 1, savedHash = "saved", loads = 0, runs = 0, started = false, release!: () => void;
    const refs: WeakRef<object>[] = [];
    const gate = new Promise<void>(resolve => { release = resolve; });
    const targets = async () => { started = true; await gate; return [{ id: G, kind: "text", name: "General" }]; };
    const bots = { setPageAuthorizer() {}, worked: async () => {},
      pageBuild: async () => {
        loads++;
        const build = { version, ...(preview ? { generation, savedHash } : {}), pages: structuredClone(pages), config: {},
          manifest: { ui: { data: {}, methods: { save: { access: "owner" } } } }, guild: { id: G, name: "Server" } };
        refs.push(new WeakRef(build)); return build;
      },
      pickerChannels: async (_guild: string, _bot: string, _ids: string[], _spend: () => void, waiting: () => void) => { waiting(); return targets(); },
      previewConfigTargets: async () => ({ channels: await targets() }),
      runPage: async () => { runs++; return { ok: true, result: null }; },
    };
    const access = { pageRights: async () => ({ rights: "owner", version, guild: { id: G, name: "Server" } }) };
    const routes = new PageRoutes(bots as any, access as any);
    const pending = routes.call(routeHarness([]).session(), "bot", { guild: G, preview, version: 1,
      id: "waiting-picker-call", method: "save", args: { where: G } }).then(
      answer => ({ ok: true as const, answer }), error => ({ ok: false as const, error }));
    try {
      await tick(); await tick();
      assert.ok(started, change);
      assert.equal(loads, 1, change);
      if (globalThis.gc) {
        globalThis.gc();
        assert.equal(refs[0]!.deref(), undefined, `${change}: picker waits release the build too`);
      }
      if (change.endsWith("version")) version++;
      if (change === "saved-hash") savedHash = "new-save";
      if (change === "generation") generation++;
    } finally { release(); }
    const answer = await pending;
    assert.equal(loads, preview ? 2 : 1, change);
    assert.equal(runs, change === "none" ? 1 : 0, change);
    if (change === "none") assert.ok(answer.ok);
    else assert.ok(!answer.ok && answer.error.status === 409 && answer.error.code === "version_changed", change);
  }
});

// Real pageBuild, Versions.releasedPage and live runPage, with storage and dispatch counted at their boundaries.
function fieldInvocationHarness(type: "text" | "member" | "channel" | "role", large = false, options: { title?: boolean; holdRuns?: boolean } = {}) {
  const manifest = { ui: { data: { draft: { access: "guildAdmin", input: { type: "object", properties: { value: { type: "string" } } } } }, methods: { save: { access: "guildAdmin" } } } } as unknown as BotManifest;
  const main = page(`<Form action={bot.method("save")}><Field name="value" label="Value" type="${type}" /><Message of={bot.data("draft")} live /></Form>`);
  const files = { "ui/index.tsx": options.title ? main.replace('title="Test" access="member"', `title={bot.data("draft", { value: "${U}" }).t} access="guildAdmin"`) : main,
    ...Object.fromEntries(large ? range(9).map(i => [`ui/f${i}.tsx`, page(`<Text>${"x".repeat(55_000)}${i}</Text>`)]) : []) };
  const compiled = compilePages(files, manifest);
  assert.deepEqual(compiled.problems, []);
  const encoded = JSON.stringify(compiled.pages), script = JSON.stringify(large ? "s".repeat(4 << 20) : "");
  const state = { version: 1, builds: 0, versions: 0, pointers: 0, rights: 0, lookups: 0, runs: 0 };
  const refs: WeakRef<object>[] = [];
  const queries: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const db = { query: async (sql: string) => {
    queries.push(sql);
    if (sql === "select version from bot_releases where bot = $1") {
      state.pointers++; return { rows: [{ version: state.version }] };
    }
    if (sql.includes("from bot_releases r")) {
      assert.match(sql, /join bot_versions v on v.bot = r.bot and v.version = r.version where r.bot = \$1/);
      state.pointers++;
    } else assert.match(sql, /from bot_versions where bot = \$1 and version = \$2/);
    state.versions++;
    // Model the database projection: an unused script must not be transferred or parsed in the first place.
    return { rows: [{ version: state.version, ...(/\bscript\b|\*/.test(sql) ? { script: JSON.parse(script) } : {}),
      manifest: structuredClone(manifest), pages: JSON.parse(encoded), created_at: 0 }] };
  } };
  const bots = new Bots({ db, versions: new Versions(db as any), rest: {}, admin: { directory: { bot: async () => ({ app: null }) } },
    dispatcher: { dispatch: async (event: any) => {
      state.runs++; assert.equal(event.version, state.version);
      if (options.holdRuns) await gate;
      return { ran: true, outcome: { ok: true, result: event.op === "data" ? { content: "Hello", t: "Title" } : event.args } };
    } },
  } as any);
  const pageBuild = bots.pageBuild.bind(bots);
  bots.pageBuild = async (...args) => {
    const build = await pageBuild(...args);
    state.builds++; refs.push(new WeakRef(build)); return build;
  };
  bots.pageMember = async () => { state.lookups++; await gate; return "Name"; };
  const access = { pageRights: async () => {
    state.rights++;
    const { rows: [release] } = await db.query("select version from bot_releases where bot = $1");
    return { rights: "manager", version: release!.version, closed: false, guild: { id: G, name: "Server" } };
  } };
  const routes = new PageRoutes(bots, access as any), session = routeHarness([]).session();
  const scope = { guild: G, preview: false, version: 1 };
  const call = (value: string, id = "security-11-call") => routes.call(session, "bot", { ...scope, method: "save", args: { value }, id });
  const data = (value: string) => routes.data(session, "bot", { ...scope, fetches: [{ name: "draft", args: { value } }] });
  return { bots, routes, access, session, scope, state, refs, queries, release, call, data };
}

test("security 11: 30 data fetches waiting on member checks release their builds and hold under 20 MB", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  const h = fieldInvocationHarness("member", true);
  await (h.routes as any).load(h.session, "bot", h.scope);
  h.refs.length = 0;
  await tick(); globalThis.gc();
  const heap = () => { const usage = process.memoryUsage(); return usage.heapUsed + usage.external; };
  const before = heap();
  const pending = range(30).map(i => h.data(String(BigInt(U) + BigInt(i))));
  try {
    await tick(); await tick(); globalThis.gc();
    assert.equal(h.state.lookups, 30, "one fetch and one member check each fit the real 60-token burst");
    assert.equal(h.state.runs, 0);
    assert.equal(h.refs.length, 30);
    assert.ok(h.refs.every(ref => ref.deref() === undefined), "neither the fetch nor its request memo retains the build");
    const held = heap() - before;
    t.diagnostic(`30 waiting data requests hold ${(held / 1_000_000).toFixed(2)} MB`);
    assert.ok(held < 20_000_000, `held ${held} bytes across 30 requests`);
  } finally { h.release(); }
  const answers = await Promise.all(pending);
  assert.ok(answers.every(batch => batch[0]!.ok));
  assert.equal(h.state.runs, 30);
  assert.equal(h.state.builds, 31, "only the warmup and the requests' first loads read builds");
});

test("security 11: text-only methods and live data fetches load their builds once", async () => {
  for (const route of ["call", "data"] as const) {
    const h = fieldInvocationHarness("text");
    await h[route]("Hello");
    assert.deepEqual(h.state, { version: 1, builds: 1, versions: 1, pointers: 3, rights: 2, lookups: 0, runs: 1 }, route);
  }
});

test("security 11: a waiting live call rechecks the release pointer without loading the whole version twice", async () => {
  const h = fieldInvocationHarness("member");
  const pending = h.call(U);
  try {
    await tick();
    assert.equal(h.state.lookups, 1);
    assert.equal(h.state.pointers, 3);
    assert.equal(h.state.runs, 0);
  } finally { h.release(); }
  assert.deepEqual(await pending, { ok: true, result: { value: U } });
  assert.equal(h.state.pointers, 4, "the post-wait permissions read includes the fresh release pointer");
  assert.equal(h.state.versions, 1);
  assert.equal(h.state.builds, 1);
  // A previously checked member has no pending lookup: neither an extra rights read nor a reload is needed.
  await h.call(U, "security-11-known-member");
  assert.equal(h.state.lookups, 1);
  assert.equal(h.state.rights, 5);
  assert.equal(h.state.versions, 2);
});

test("security 11: data whose version changes during a field check returns 409 and runs nothing", async () => {
  const h = fieldInvocationHarness("member");
  const pending = h.data(U);
  try {
    await tick();
    assert.equal(h.state.lookups, 1);
    h.state.version++;
  } finally { h.release(); }
  const [answer] = await pending;
  assert.ok(answer && !answer.ok && answer.error.status === 409 && answer.error.code === "version_changed");
  assert.equal(h.state.runs, 0);
  assert.equal(h.state.versions, 1, "a changed release is rejected without reading its bundle");
});

test("security 11: known picker targets do not recheck; shared pending picker reads release every build", async () => {
  for (const type of ["channel", "role"] as const) {
    const h = fieldInvocationHarness(type);
    const kind = type === "channel" ? "channels" : "roles", key = `${kind}::${G}`;
    const value = [{ id: G, name: "General", kind: "text", color: 0 }];
    (h.bots as any).configLabels.set(key, { at: Date.now(), value });
    await h.call(G);
    assert.equal(h.state.rights, 2, `${type}: a cached target needs no post-check read`);
    assert.equal(h.state.builds, 1);
    (h.bots as any).configLabels.clear();
    h.refs.length = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let reads = 0;
    const first = (h.bots as any).pickerList(kind, G, "bot", [G], async () => {
      reads++; await gate; return { value, keep: true };
    });
    const pending = [h.call(G, "security-11-picker-call"), h.data(G)];
    try {
      await tick(); await tick();
      assert.equal(h.state.runs, 1);
      assert.equal(h.refs.length, 2);
      if (globalThis.gc) {
        globalThis.gc();
        assert.ok(h.refs.every(ref => ref.deref() === undefined), `${type}: both routes release their build on a shared pending read`);
      }
    } finally { release(); }
    await first;
    await Promise.all(pending);
    assert.equal(reads, 1);
    assert.equal(h.state.runs, 3);
    assert.equal(h.state.rights, 8, `${type}: both waiting routes recheck rights`);
    assert.equal(h.state.builds, 3);
  }
});

test("security 12: live page builds neither read nor carry a script", async () => {
  const h = fieldInvocationHarness("text", true);
  const build = await h.bots.pageBuild(U, "bot", false, G);
  assert.equal("script" in build, false);
  assert.equal(build.version, 1);
  assert.equal(build.pages?.length, 10);
  assert.ok(build.manifest.ui?.methods?.save);
  assert.equal(h.queries.length, 1, "the page and release pointer are read together");
  assert.match(h.queries[0]!, /select v\.version, v\.manifest, v\.pages(?:, v\.blob_key)? from bot_releases/);
  assert.doesNotMatch(h.queries[0]!, /\bscript\b|\*/);
});

test("security 12: 20 lists waiting on title member checks release their builds and hold under 20 MB", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  const h = fieldInvocationHarness("member", true, { title: true });
  await (h.routes as any).load(h.session, "bot", h.scope);
  h.refs.length = 0;
  await tick(); globalThis.gc();
  const heap = () => { const usage = process.memoryUsage(); return usage.heapUsed + usage.external; };
  const before = heap();
  const pending = range(20).map(() => h.routes.list(h.session, "bot", h.scope));
  try {
    await tick(); await tick(); globalThis.gc();
    assert.equal(h.state.lookups, 20, "list, title fetch and member check each spend one of the real 60 burst tokens");
    assert.equal(h.state.runs, 0);
    assert.equal(h.refs.length, 20);
    assert.ok(h.refs.every(ref => ref.deref() === undefined), "neither list preparation nor its title fetches keep a build");
    const held = heap() - before;
    t.diagnostic(`20 waiting lists hold ${(held / 1_000_000).toFixed(2)} MB`);
    assert.ok(held < 20_000_000, `held ${held} bytes across 20 lists`);
  } finally { h.release(); }
  const answers = await Promise.all(pending);
  assert.ok(answers.every(entries => entries.length === 10 && entries.some(entry => entry.title === "Title")));
  assert.equal(h.state.runs, 20);
  assert.equal(h.state.builds, 21, "only the warmup and the requests' first loads read builds");
});

test("security 12: 60 live calls and 60 data requests with runs held open together hold under 20 MB", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  const h = fieldInvocationHarness("text", true, { holdRuns: true });
  await (h.routes as any).load(h.session, "bot", h.scope);
  h.refs.length = 0;
  await tick(); globalThis.gc();
  const heap = () => { const usage = process.memoryUsage(); return usage.heapUsed + usage.external; };
  const before = heap();
  // Two viewers each fill their own burst. All 120 runs stay open during the same measurement.
  const viewer = routeHarness([]).session(V);
  const calls = range(60).map(i => h.call("Hello", `security-12-call-${i}`));
  const data = range(60).map(() => h.routes.data(viewer, "bot", { ...h.scope, fetches: [{ name: "draft", args: { value: "Hello" } }] }));
  try {
    await tick(); await tick(); globalThis.gc();
    assert.equal(h.state.lookups, 0);
    assert.equal(h.state.runs, 120, "all calls and one-fetch requests reach dispatch under the real guard");
    assert.equal(h.refs.length, 120);
    assert.ok(h.refs.every(ref => ref.deref() === undefined), "live runs and data memos keep no per-request build");
    const held = heap() - before;
    t.diagnostic(`120 open live runs hold ${(held / 1_000_000).toFixed(2)} MB`);
    assert.ok(held < 20_000_000, `held ${held} bytes across 120 runs`);
  } finally { h.release(); }
  assert.ok((await Promise.all(calls)).every(answer => answer.ok));
  assert.ok((await Promise.all(data)).every(batch => batch[0]!.ok));
  assert.equal(h.state.builds, 121, "only the warmup and the requests' first loads read builds");
});

/**
 * 60 preview calls or one-fetch reads of a real preview build (10 pages over 0.5 MB, a 4 MB script) under real Bots,
 * PageRoutes and its guard, alternating owner and admin views so every request makes a new pruned view, with every run
 * held open. `pendingServers`: another request of the same person is reading their Discord servers all the while.
 */
async function previewRunsHeld(t: TestContext, route: "call" | "data", pendingServers = false) {
  const manifest = { ui: { data: { rows: { access: "guildAdmin" } }, methods: { save: { access: "guildAdmin" } } }, config: {} } as unknown as BotManifest;
  const files = { "ui/index.tsx": page('<Form action={bot.method("save")}><Field name="text" label="Text" type="text" /></Form><Text>{bot.data("rows")}</Text>'),
    ...Object.fromEntries(range(9).map(i => [`ui/f${i}.tsx`, page(range(540).map(k => `<Text>{"p${i}n${k} ${"y".repeat(60)}"}</Text>`).join(""))])) };
  let bundles = 0, runs = 0, release!: () => void, answerServers!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const servers = new Promise<Array<{ id: string }>>(resolve => { answerServers = () => resolve([{ id: G }]); });
  const bots = new Bots({ db: { query: async () => ({ rows: [], rowCount: 0 }) }, rest: {},
    drafts: { read: async () => ({ files, problems: [], ignored: [] }) },
    dispatcher: { preview: async () => { runs++; await gate; return { outcome: { ok: true, result: "done" } }; } },
  } as any);
  bots.worked = async (_user, bot) => ({ bot, previewGeneration: 1, owner: U });
  (bots as any).configGuildChoices = async () => ({ guilds: [{ id: G, name: "Test server" }] });
  bots.pageRevision = async () => ({ generation: 1, savedHash: "saved", version: null, pageMadeAt: new Date() });
  bots.bundle = async () => {
    bundles++;
    const compiled = compilePages(files, manifest);
    assert.deepEqual(compiled.problems, []);
    assert.equal(compiled.pages.length, 10);
    assert.ok(JSON.stringify(compiled.pages).length > 500_000);
    return { ok: true, script: "s".repeat(4 << 20), manifest, handlers: [], pages: compiled.pages, warnings: [] };
  };
  const builds: WeakRef<object>[] = [], views: WeakRef<object>[] = [], seenViews = new WeakSet<object>();
  const pageBuild = bots.pageBuild.bind(bots);
  bots.pageBuild = async (...args) => { const build = await pageBuild(...args); builds.push(new WeakRef(build)); return build; };
  const runPage = bots.runPage.bind(bots);
  bots.runPage = async (bot, user, build, event) => {
    assert.deepEqual(Object.keys(build!).sort(), ["generation", "manifest", "script"]);
    return runPage(bot, user, build, event);
  };
  const routes = new PageRoutes(bots, { memberGuilds: () => servers } as any), session = routeHarness([]).session();
  const view = (routes as any).view.bind(routes);
  (routes as any).view = (...args: unknown[]) => {
    const result = view(...args);
    if (!seenViews.has(result.pages)) { seenViews.add(result.pages); views.push(new WeakRef(result.pages)); }
    return result;
  };
  const version = (await bots.pageBuild(U, "bot", true, G)).version;
  for (const as of ["owner", "admin"]) await (routes as any).load(session, "bot", { guild: G, preview: true, as });
  // As a live page of a bot they don't own does: the person's shared server list, its Discord read still waiting.
  if (pendingServers) (routes as any).snapshot(session);
  builds.length = 0; views.length = 0;
  await tick(); globalThis.gc!();
  const heap = () => { const usage = process.memoryUsage(); return usage.heapUsed + usage.external; };
  const before = heap();
  const pending = range(60).map(i => {
    const scope = { guild: G, preview: true, version, as: i % 2 ? "admin" as const : "owner" as const };
    return route === "call"
      ? routes.call(session, "bot", { ...scope, id: `security-13-preview-${i}`, method: "save", args: { text: "Hello" } }).then(answer => answer.ok)
      : routes.data(session, "bot", { ...scope, fetches: [{ name: "rows", args: {} }] }).then(batch => batch[0]!.ok);
  });
  const label = `60 open preview ${route} runs${pendingServers ? " beside another request's Discord read" : ""}`;
  try {
    await tick(); await tick(); globalThis.gc!();
    assert.equal(runs, 60, `${label}: all requests reach the held run under the real guard`);
    assert.equal(bundles, 1, "preview calls share the cached bundle");
    assert.equal(views.length, 60, "alternating rights force a new pruned view for every request");
    assert.equal(builds.length, 60);
    assert.ok(builds.every(ref => ref.deref() === undefined), `${label}: preview runs and request memos release the build wrappers`);
    assert.equal(views.filter(ref => ref.deref()).length, 1, "only the last cached view survives");
    const held = heap() - before;
    t.diagnostic(`${label} hold ${(held / 1_000_000).toFixed(2)} MB`);
    assert.ok(held < 20_000_000, `${label}: held ${held} bytes`);
  } finally { release(); answerServers(); }
  assert.ok((await Promise.all(pending)).every(Boolean));
}

test("security 13: 60 preview calls and fetches hold under 20 MB when owner/admin views evict each other", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  for (const route of ["call", "data"] as const) await previewRunsHeld(t, route);
});

test("security 13: a live method waiting for fresh Discord rights holds no build", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to check build collection"); return; }
  const h = fieldInvocationHarness("text", true);
  let reads = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pageRights = h.access.pageRights;
  Object.assign(h.access, {
    memberGuilds: async () => { if (++reads > 1) await gate; return [{ id: G }]; },
    pageRights: async (_session: unknown, _bot: string, _guild: string, snapshot: () => Promise<unknown>) => {
      await snapshot(); return pageRights();
    },
  });
  await (h.routes as any).load(h.session, "bot", h.scope);
  const pending = h.call("Hello");
  try {
    await tick(); await tick(); globalThis.gc();
    assert.equal(reads, 2, "the method refreshes the cached Discord servers");
    assert.equal(h.state.runs, 0);
    assert.equal(h.state.builds, 1, "only the warmup loads a build before Discord answers");
    assert.equal(h.refs.length, 1);
    assert.equal(h.refs[0]!.deref(), undefined, "the warmup build is collectable while fresh rights wait");
  } finally { release(); }
  assert.deepEqual(await pending, { ok: true, result: { value: "Hello" } });
  assert.equal(h.state.builds, 2);
  assert.equal(h.state.rights, 3, "the warmup reads rights once, the method before and after its load");
  assert.equal(reads, 2, "the check after the load reuses the fresh answer: Discord is not asked with the build held");
});

test("security 13: live methods refuse failed rights before loading or comparing versions", async () => {
  for (const change of ["rights", "requested-version", "build-version"] as const) {
    const h = fieldInvocationHarness("text");
    const pageRights = h.access.pageRights;
    h.access.pageRights = async () => {
      if (change === "rights") throw new ApiError(403, "page_forbidden", "You no longer have access");
      if (change === "requested-version") h.state.version++;
      const actor = await pageRights();
      if (change === "build-version") h.state.version++;
      return actor;
    };
    if (change === "rights") h.state.version++;
    await assert.rejects(h.call("Hello"), { status: change === "rights" ? 403 : 409,
      code: change === "rights" ? "page_forbidden" : "version_changed" });
    assert.equal(h.state.builds, change === "rights" ? 0 : 1);
    assert.equal(h.state.runs, 0);
  }
});

/**
 * One admin (Manage Server) of a bot someone else owns, over real PageRoutes, its authorizer and real GuildAccess, as
 * the review's s14/crosswait.ts has it. The database answers each statement after `dbMs`, Discord each read after
 * `discordMs`, and a Discord read in flight is shared, as Auth.discord shares it. `holdNextQuery` holds the next
 * statement until released, `gateNextRead` the next Discord read until opened or failed; `holdRuns` holds every run.
 */
function adminHarness(options: { dbMs?: number; discordMs?: number; large?: boolean; holdRuns?: boolean } = {}) {
  const manifest = { ui: { data: { rows: { access: "guildAdmin" } }, methods: { save: { access: "guildAdmin" } } }, config: {} } as unknown as BotManifest;
  const compiled = compilePages({ "ui/index.tsx": page('<Form action={bot.method("save")}><Field name="text" label="Text" type="text" /></Form><Text>{bot.data("rows")}</Text>'),
    ...Object.fromEntries(options.large ? range(9).map(i => [`ui/f${i}.tsx`, page(range(540).map(k => `<Text>{"p${i}n${k} ${"y".repeat(60)}"}</Text>`).join(""))]) : []) }, manifest);
  assert.deepEqual(compiled.problems, []);
  const encoded = JSON.stringify(compiled.pages);
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const state = { reads: 0, runs: 0, afterBuild: undefined as (() => unknown) | undefined, onQuery: undefined as ((sql: string) => void) | undefined };
  const refs: WeakRef<object>[] = [];
  let nextQuery: Promise<void> | undefined, nextRead: Promise<void> | undefined, asking: Promise<unknown> | undefined;
  const db = { query: async (sql: string) => {
    state.onQuery?.(sql);
    const held = nextQuery; nextQuery = undefined;
    if (held) await held;
    if (options.dbMs) await sleep(options.dbMs);
    if (sql.includes("from (select 1) x left join app_bots o")) return { rows: [{ owner: W, other: false, per_server: false, blocked: false, version: 1, stranger: false, config: null }] };
    if (sql.includes("left join bot_shares")) return { rows: [{ owner: W, shared: false, collaborator: false }] };
    if (sql.includes("b.guild = $2")) return { rows: [{ id: G, name: "Server" }] };
    throw new Error(`unexpected statement: ${sql.slice(0, 80)}`);
  } };
  const auth = { accessToken: async () => "token", discord: async () => {
    if (asking) return await asking;
    const gate = nextRead; nextRead = undefined;
    const asked = (async () => {
      state.reads++;
      if (gate) await gate;
      else if (options.discordMs) await sleep(options.discordMs);
      return [{ id: G, name: "Server", icon: null, permissions: "32" }];
    })();
    asking = asked;
    try { return await asked; } finally { if (asking === asked) asking = undefined; }
  } };
  const access = new GuildAccess({ db: db as any, auth: auth as any });
  let authorize!: Parameters<Bots["setPageAuthorizer"]>[0], releaseRuns!: () => void;
  const runs = new Promise<void>(resolve => { releaseRuns = resolve; });
  // As Dispatcher.pageAuthorization: a refusal is the call's outcome, and nothing runs.
  const dispatcher = { dispatch: async (event: PageEvent) => {
    try { await authorize(event, 0); }
    catch (error) {
      const { code, status } = error as ApiError;
      return { ran: true, outcome: { ok: false, error: "no",
        reason: code === "version_changed" ? code : !status || status === 429 || status >= 500 ? "page_unavailable" : "page_forbidden" } };
    }
    state.runs++;
    if (options.holdRuns) await runs;
    return { ran: true, outcome: { ok: true, result: event.op === "data" ? { rows: [] } : "done" } };
  } };
  const bots = {
    setPageAuthorizer(fn: typeof authorize) { authorize = fn; }, worked: async () => {},
    pageRevision: async () => ({ generation: 0, savedHash: null, version: 1, pageMadeAt: null }),
    pageBuild: async (_user: string, _bot: string, _preview: boolean, guild: string) => {
      if (options.dbMs) await sleep(2 * options.dbMs);
      const build = { version: 1, manifest: structuredClone(manifest), pages: JSON.parse(encoded), config: {}, guild: { id: guild, name: "Server" } };
      refs.push(new WeakRef(build));
      const after = state.afterBuild; state.afterBuild = undefined;
      await after?.();
      return build;
    },
    runPage: (bot: string, user: string, build: Parameters<Bots["runPage"]>[2], event: PageEvent) =>
      Bots.prototype.runPage.call({ deps: { dispatcher } } as unknown as Bots, bot, user, build, event),
  };
  const routes = new PageRoutes(bots as unknown as Bots, access), session = routeHarness([]).session();
  const scope = { guild: G, preview: false, version: 1 };
  const answer = (error: unknown) => error instanceof ApiError ? `${error.status} ${error.code}` : Promise.reject(error);
  return {
    routes, state, refs, releaseRuns,
    warm: () => (routes as any).load(session, "bot", scope),
    call: (id: string) => routes.call(session, "bot", { ...scope, id, method: "save", args: { text: "Hi" } }).then(() => "ok", answer),
    data: () => routes.data(session, "bot", { ...scope, fetches: [{ name: "rows", args: {} }] })
      .then(([result]) => !result ? "no answer" : result.ok ? "ok" : `${result.error.status} ${result.error.code}`),
    holdNextQuery: () => { let release!: () => void; nextQuery = new Promise(resolve => { release = resolve; }); return release; },
    gateNextRead: () => {
      let open!: () => void, fail!: (error: ApiError) => void;
      nextRead = new Promise((resolve, reject) => { open = resolve; fail = reject; });
      return { open, fail };
    },
  };
}
const ticksUntil = async (done: () => boolean, most = 200) => { for (let i = 0; i < most && !done(); i++) await tick(); };

test("security 14: an admin's overlapping page requests all run, and a Discord failure stays the failing call's 503", async t => {
  await t.test("a second press during the first's fresh read", async () => {
    // Its own fresh read drops the session's shared server list at once and makes a new one only after its database
    // reads (held here). The first call's later checks judge by the servers it read, so it never meets that gap, where
    // no servers would have been a 403.
    const h = adminHarness();
    const read = h.gateNextRead();
    const first = h.call("security-14-first");
    await ticksUntil(() => h.state.reads === 1);
    assert.equal(h.state.reads, 1, "the first call's fresh read is in flight");
    const release = h.holdNextQuery();
    const second = h.call("security-14-second");
    read.open();
    assert.equal(await first, "ok", "the first call runs on the servers it read");
    release();
    assert.equal(await second, "ok");
    assert.deepEqual([h.state.reads, h.state.runs], [2, 2]);
  });
  await t.test("a press just before a data fetch's proof is made", async () => {
    // The fetch still runs as the admin its checks found.
    const h = adminHarness();
    let second: Promise<string> | undefined, release: (() => void) | undefined, installs = 0;
    // The fetch's second installation read (its check after the load) is its last statement before the proof.
    h.state.onQuery = sql => {
      if (!sql.includes("b.guild = $2") || ++installs !== 2) return;
      release = h.holdNextQuery();
      second = h.call("security-14-second");
    };
    assert.equal(await h.data(), "ok", "the fetch runs on the servers it read");
    h.state.onQuery = undefined;
    release!();
    assert.equal(await second, "ok");
    assert.equal(h.state.runs, 2);
  });
  await t.test("a second press whose fresh read fails, once the first has its build", async () => {
    // The failure is the second call's answer (503, try again shortly): the first never waits on that read with its
    // build, nor turns its failure into a 403.
    const h = adminHarness();
    let second: Promise<string> | undefined, read: ReturnType<typeof h.gateNextRead> | undefined;
    h.state.afterBuild = async () => {
      read = h.gateNextRead();
      second = h.call("security-14-second");
      await ticksUntil(() => h.state.reads === 2);
    };
    const first = h.call("security-14-first");
    await ticksUntil(() => h.state.runs === 1);
    read!.fail(new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again", undefined, 5));
    assert.equal(await first, "ok");
    assert.equal(await second, "503 page_unavailable");
    assert.equal(h.state.runs, 1);
  });
  await t.test("s14/crosswait.ts's timings", async () => {
    // The database 1 ms a statement, Discord 5 ms a read, a method press N ms after a press or a fetch. Before, a band
    // of offsets refused the first request 403.
    const refused: string[] = [];
    for (const first of ["call", "data"] as const) for (let offset = 0; offset <= 32; offset++) {
      const h = adminHarness({ dbMs: 1, discordMs: 5 });
      const before = first === "call" ? h.call(`security-14-before-${offset}`) : h.data();
      await new Promise(resolve => setTimeout(resolve, offset));
      const answers = await Promise.all([before, h.call(`security-14-after-${offset}`)]);
      if (answers.some(answer => answer !== "ok")) refused.push(`${first}, then a call ${offset} ms later: ${answers.join(", ")}`);
    }
    assert.deepEqual(refused, []);
  });
});

test("security 14: 60 preview calls and 60 live data fetches beside another request's Discord read hold under 20 MB", async t => {
  if (!globalThis.gc) { t.skip("Run with node --expose-gc to measure retained heap"); return; }
  // Previews never use the person's servers, so they never wait on them.
  for (const route of ["call", "data"] as const) await t.test(`preview ${route}s`, async t => { await previewRunsHeld(t, route, true); });
  await t.test("live data fetches", async t => {
    // Live fetches that loaded their builds before a newer method press began its fresh read judge by the servers they
    // read: they reach their runs (held open here) and keep no build while that read waits.
    const h = adminHarness({ large: true, holdRuns: true });
    // 61 requests of one viewer are more than the guard's burst of 60.
    (h.routes as any).guard.take = () => {};
    await h.warm();
    h.refs.length = 0;
    await tick(); globalThis.gc!();
    const heap = () => { const usage = process.memoryUsage(); return usage.heapUsed + usage.external; };
    const before = heap();
    let newer: Promise<string> | undefined, read: ReturnType<typeof h.gateNextRead> | undefined;
    h.state.afterBuild = () => { read = h.gateNextRead(); newer = h.call("security-14-newer"); };
    const pending = range(60).map(() => h.data());
    try {
      await ticksUntil(() => h.state.runs === 60, 400);
      globalThis.gc!();
      assert.equal(h.state.reads, 2, "the newer press's fresh read still waits");
      assert.equal(h.state.runs, 60, "every fetch reaches its run without waiting on that read");
      assert.equal(h.refs.length, 60);
      assert.ok(h.refs.every(ref => ref.deref() === undefined), "no fetch keeps its build");
      const held = heap() - before;
      t.diagnostic(`60 open live data runs beside another request's Discord read hold ${(held / 1_000_000).toFixed(2)} MB`);
      assert.ok(held < 20_000_000, `held ${held} bytes across 60 fetches`);
    } finally { read?.open(); h.releaseRuns(); }
    assert.ok((await Promise.all(pending)).every(answer => answer === "ok"));
    assert.equal(await newer, "ok");
  });
});
