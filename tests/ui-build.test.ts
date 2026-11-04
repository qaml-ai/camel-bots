import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, test } from "node:test";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { BUNDLE_LIMITS, BundleError } from "../src/runtime/build.ts";
import { UiBuilds } from "../src/runtime/ui-build.ts";
import type { RpcMethods } from "../src/shared/bot-ui.ts";

const appOrigin = "https://bots.camelai.com";
const builds = new UiBuilds();
after(() => builds.close());
const methods: RpcMethods = {
  increment: { scope: "guild", effect: "write", input: { type: "object", properties: { by: { type: "integer" } }, required: ["by"] }, output: { type: "integer" } },
  title: { scope: "bot", effect: "read", input: { type: "null" }, output: { type: "string", enum: ["Ready", "Waiting"] } },
};
const manifest = { ui: { entry: "ui/index.html" }, rpc: methods };
const sources = (script = "document.querySelector('output').textContent = 'Ready';", html = '<output>Loading</output><script src="./main.js"></script>') => ({
  "bot.ts": "export default {};", "ui/index.html": html, "ui/main.js": script,
});
type Node = DefaultTreeAdapterMap["node"];
function blocks(html: string, tag: string): string[] {
  const found: string[] = [];
  const visit = (node: Node) => {
    if (!("tagName" in node)) return;
    if (node.tagName === tag) found.push(node.childNodes.map(child => child.nodeName === "#text" ? (child as DefaultTreeAdapterMap["textNode"]).value : "").join(""));
    for (const child of node.childNodes) visit(child);
  };
  for (const child of parse(html).childNodes) visit(child);
  return found;
}

test("UI is optional but the whole project shares the existing source limits", async () => {
  assert.equal(await builds.build(sources(), {}, appOrigin), null);
  await assert.rejects(builds.build({ "bot.ts": "x".repeat(BUNDLE_LIMITS.fileBytes + 1) }, {}, appOrigin), /bot.ts: at most/);
  const tooMany = Object.fromEntries(Array.from({ length: BUNDLE_LIMITS.files + 1 }, (_, index) => [`ui/${index}.js`, ""]));
  await assert.rejects(builds.build(tooMany, manifest, appOrigin), /Too many files/);
  const large = Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`ui/${index}.js`, "x".repeat(BUNDLE_LIMITS.fileBytes)]));
  await assert.rejects(builds.build(large, manifest, appOrigin), /Too large/);
});

test("local HTML, CSS, TSX, JSON and pinned React produce one hashed self-contained page", async () => {
  const artifact = await builds.build({
    "bot.ts": "export default {};",
    "ui/index.html": '<!doctype html><html><head><title>Counter</title><link rel="stylesheet" href="./main.css"></head><body><main id="root"></main><img src="./logo.svg"><script type="module" src="./main.tsx"></script></body></html>',
    "ui/main.css": 'body { color: navy; background-image: url("./logo.svg"); }',
    "ui/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="2" cy="2" r="2"/></svg>',
    "ui/meta.json": '{"title":"Counter"}',
    "ui/main.tsx": `import { createRoot } from "react-dom/client";
      import { useState } from "react";
      import { bot } from "@camel/bot";
      import meta from "./meta.json";
      function Counter() { const [count, setCount] = useState(0); return <button onClick={async () => setCount(await bot.call("increment", { by: 1 }))}>{meta.title}: {count}</button>; }
      createRoot(document.getElementById("root")!).render(<Counter/>);`,
  }, manifest, appOrigin);
  assert.ok(artifact);
  const script = blocks(artifact.html, "script"), style = blocks(artifact.html, "style");
  assert.equal(script.length, 1);
  assert.equal(style.length, 1);
  for (const content of [...script, ...style]) assert.ok(artifact.csp.includes(`'sha256-${createHash("sha256").update(content).digest("base64")}'`));
  assert.match(artifact.html, /data:image\/svg\+xml/);
  assert.doesNotMatch(artifact.html, /<script[^>]+src=|<link\b/);
  assert.match(artifact.csp, /sandbox allow-scripts;/);
  assert.doesNotMatch(artifact.csp, /allow-same-origin|unsafe-inline|unsafe-eval/);
  assert.match(artifact.csp, /connect-src 'none';/);
  assert.match(artifact.csp, /frame-src 'none';/);
  assert.match(artifact.csp, /frame-ancestors https:\/\/bots.camelai.com$/);
  assert.equal(artifact.bytes, Buffer.byteLength(artifact.html));
  assert.match(artifact.buildVersion, /react@19\.3\.0;/);
  assert.match(artifact.hash, /^[a-f0-9]{64}$/);
});

test("artifact identity is deterministic while the source revision also covers backend code", async () => {
  const original = sources(), reordered = Object.fromEntries(Object.entries(original).reverse());
  const [a, b, c] = await Promise.all([
    builds.build(original, manifest, appOrigin), builds.build(reordered, manifest, appOrigin),
    builds.build({ ...original, "bot.ts": "export default { rpc: {} };" }, manifest, appOrigin),
  ]);
  assert.ok(a && b && c);
  assert.deepEqual(a, b);
  assert.equal(a.hash, c.hash);
  assert.notEqual(a.sourceHash, c.sourceHash);
  const docs = await builds.build({ ...original, "README.md": "changed docs" }, manifest, appOrigin);
  assert.equal(a.sourceHash, docs?.sourceHash);
});

test("HTML rejects network sources, document escapes and unsupported inline execution", async () => {
  const bad = [
    '<script src="https://example.com/code.js"></script>', '<link rel="stylesheet" href="//example.com/style.css">',
    '<iframe src="https://example.com"></iframe>', '<base href="https://example.com">', '<meta http-equiv="refresh" content="0;url=https://example.com">',
    '<button onclick="alert(1)">Click</button>', '<p style="color:red">Inline</p>', '<a href="javascript:alert(1)">Click</a>',
    '<img srcset="https://example.com/image.png 1x">', '<form action="https://example.com"></form>',
    '<template><script>globalThis.ran = true;</script></template>',
  ];
  await Promise.all(bad.map(html => assert.rejects(builds.build(sources("", html), manifest, appOrigin), error => error instanceof BundleError && error.problems[0].file === "ui/index.html")));
  await assert.rejects(builds.build(sources(), manifest, `${appOrigin}/path`), /app origin/);
  await assert.rejects(builds.build(sources(), { ...manifest, ui: { entry: "ui/../bot.ts" } }, appOrigin), /No UI entry/);
});

test("imports stay within UI files and the explicit platform modules", async () => {
  await Promise.all([
    'import "../bot.ts";', 'import "node:fs";', 'import "https://example.com/code.js";',
    'import "lodash";', 'import "react-dom/server";', 'const name = "./local.js"; import(name);',
  ].map(script => assert.rejects(builds.build({ ...sources(script), "ui/local.js": "export const n=1;" }, manifest, appOrigin), /UI imports|Cannot import/)));
  await assert.rejects(builds.build({ ...sources(), "ui/main.css": '@import "https://example.com/style.css";', "ui/index.html": '<link rel="stylesheet" href="main.css">' }, manifest, appOrigin), /Cannot import/);
});

test("declared methods generate browser types and report source lines for invalid calls", async () => {
  await assert.rejects(builds.build({
    ...sources(), "ui/index.html": '<script src="main.ts"></script>',
    "ui/main.ts": `import { bot } from "@camel/bot";
bot.call("unknown", null);
bot.call("increment", { by: "one" });
const title: Promise<number> = bot.call("title", null);
process.exit(1);`,
  }, manifest, appOrigin), (error: unknown) => {
    assert.ok(error instanceof BundleError);
    assert.deepEqual(error.problems.map(problem => [problem.file, problem.line]), [["ui/main.ts", 2], ["ui/main.ts", 3], ["ui/main.ts", 4], ["ui/main.ts", 5]]);
    assert.match(error.message, /unknown|not assignable/);
    assert.match(error.message, /Cannot find name 'process'/);
    return true;
  });
});

test("compiled pages fit the runner's raw and JSON-encoded transport limits", async () => {
  const images = {
    "ui/index.html": '<main>Images</main>' + '<img src="./logo.svg">'.repeat(10),
    "ui/logo.svg": '<svg xmlns="http://www.w3.org/2000/svg"><!--' + "x".repeat(200_000) + '--></svg>',
  };
  await assert.rejects(builds.build(images, manifest, appOrigin), /browser page must fit within 2 MiB/);
  // The source and generated CSS fit their raw bounds; escaping each backslash for IPC doubles its transport size.
  const styles = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`ui/style${index}.css`, `.style${index}::after{content:"${index}${"\\\\".repeat(125_000)}"}`]));
  const encoded = { ...styles, "ui/index.html": Array.from({ length: 8 }, (_, index) => `<link rel="stylesheet" href="./style${index}.css">`).join("") };
  await assert.rejects(builds.build(encoded, manifest, appOrigin), /encoded browser page is too large/);
});

test("the worker deadline keeps the app event loop responsive and shutdown rejects queued builds", async () => {
  const bounded = new UiBuilds({ workers: 1, wallMs: 100 });
  let served = false;
  const timer = setTimeout(() => { served = true; }, 10);
  try {
    await assert.rejects(bounded.build(sources(), manifest, appOrigin), /UI check took too long/);
    assert.equal(served, true);
  } finally { clearTimeout(timer); bounded.close(); }
  const closing = new UiBuilds({ workers: 1 });
  const running = closing.build(sources(), manifest, appOrigin);
  const queued = closing.build(sources(), manifest, appOrigin);
  const rejected = Promise.all([assert.rejects(running, /UI check stopped/), assert.rejects(queued, /builder is closed/)]);
  closing.close();
  await rejected;
  await assert.rejects(closing.build(sources(), {}, appOrigin), /builder is closed/);
});
