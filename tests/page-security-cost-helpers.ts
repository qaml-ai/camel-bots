// Shared harness, shapes, and parameterized route cost check split from tests/page-security-cost.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { PageNode, PageTree } from "../src/shared/pages/tree.ts";
import { PageRoutes } from "../src/api/page-routes.ts";

export const U = "300000000000000001", G = "100000000000000001";
export const range = (length: number) => Array.from({ length }, (_, i) => i);
export const stored = (nodes: PageNode[], names = ["rows"]): PageTree => ({ v: 1, id: "old", title: { lit: "Old" }, access: "member", refresh: "off",
  data: names.map(name => ({ name, args: {} })), methods: [], configKeys: [], sourceHash: "old", root: { t: "Page", c: nodes } });
export const text = (path: string[], format = "markdown", data = 0): PageNode => ({ t: "Text", p: { format: { lit: format } }, c: [{ data, path }] });
export const table = (of: Array<string | number>, keys: string[], format = "markdown", opens?: string, data = 0): PageNode => ({ t: "Table", p: {
  of: { data, path: of }, columns: { lit: keys.map(key => ({ key, label: "", format })) }, ...(opens ? { opens: { lit: opens } } : {}),
} });
export const window = (paths: string[][], id = "w"): PageNode => ({ t: "Window", p: { id: { lit: id } }, row: {
  t: "Text", p: { format: { lit: "markdown" } }, c: paths.map(row => ({ row })),
} });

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

export { reviewShapes, routeHarness, cpuMs, collect, leastCpu, nameWorkCap };

export function registerReviewRouteCostTest(label: string, startIndex: number, endIndex?: number) {
  test(label, async t => {
  const answers = [JSON.stringify({ o: [{ u: U }, ...Array(31_970).fill(0)] }), JSON.stringify({ o: range(21_000).map(() => ({})), rows: [{ id: U }] })];
  for (const [label, pages] of reviewShapes().slice(startIndex, endIndex)) {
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
}
