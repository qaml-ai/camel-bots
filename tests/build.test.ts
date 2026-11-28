// Bundling and typechecking bots' files within limits, off the event loop (src/runtime/build.ts), and the typecheck's
// host reading nothing but the bot's files, the SDK and the standard library (src/runtime/typecheck.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, posix } from "node:path";
import ts from "typescript";
import { TEMPLATE } from "../src/api/bots.ts";
import { BUILD_LIMITS, BUNDLE_LIMITS, Builds, BundleError, codeOf, filesTooBigWords } from "../src/runtime/build.ts";
import { bundleBot } from "../src/runtime/bundle.ts";
import { SANDBOX_LIMITS } from "../src/runtime/codemode.ts";
import { checkTypes, libPath } from "../src/runtime/typecheck.ts";
import { assembleTemplate, sizeProblems } from "../src/templates/assemble.ts";
import { pastLimit } from "../src/templates/fit.ts";
import { ALL_IN_ONE } from "./template-harness.ts";

const LIB_DIR = realpathSync(dirname(createRequire(import.meta.url).resolve("typescript/lib/lib.es2023.d.ts")));

// Each level doubles the instantiations: the compiler grinds for seconds and gigabytes before it gives up.
const BOMB = `
  type Deep<T, N extends unknown[] = []> = N["length"] extends 22 ? T : Deep<{ a: T; b: T }, [...N, 0]> | Deep<{ c: T }, [...N, 0]>;
  declare const p: Deep<string>;
  declare const q: Deep<number>;
  export const r: typeof q = p;
  export default {};`;

/** The longest the event loop went without running a 10 ms timer while `work` ran. */
async function longestStall(work: Promise<unknown>) {
  let last = performance.now();
  let longest = 0;
  const ticker = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 10);
  try { await work; } catch { /* the caller checks it */ }
  clearInterval(ticker);
  return longest;
}

test("a typecheck past its time is stopped, and the event loop keeps serving meanwhile", async () => {
  const builds = new Builds({ workers: 1, wallMs: 1_500, memoryMb: 8_192 });
  // Connection: close, so fetch keeps no socket to it: one left open past the test, its server gone, threw in undici
  // after the test ended ("Cannot destructure property 'socket' of 'parser.deref(...)'").
  const server = createServer((_, response) => { response.setHeader("connection", "close"); response.end("ok"); }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  try {
    const started = performance.now();
    const bomb = builds.typecheck({ "bot.ts": BOMB });
    bomb.catch(() => {});
    const served: number[] = [];
    const requests = (async () => {
      while (performance.now() - started < 1_200) {
        const sent = performance.now();
        assert.equal(await (await fetch(url)).text(), "ok");
        served.push(performance.now() - sent);
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    })();
    const stall = await longestStall(bomb);
    await requests;
    await assert.rejects(bomb, (error: unknown) => error instanceof BundleError && /^The check took too long:\nIt ran past 1.5 s/.test(error.message));
    const elapsed = performance.now() - started;
    // Bounds with room for a busy runner, yet well under the bomb's 1.5 s: a check on the event loop would stall it throughout.
    assert.ok(elapsed >= 1_500 && elapsed < 6_000, `${Math.round(elapsed)} ms`);
    assert.ok(stall < 1_000, `the event loop stalled for ${Math.round(stall)} ms`);
    assert.ok(served.length >= 3 && Math.max(...served) < 1_000, `requests took ${served.map(Math.round).join(", ")} ms`);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await builds.close();
  }
});

test("a typecheck past its memory is stopped, and the next one runs on a new worker", async t => {
  // The time limit's clock stands still, so the memory limit stops it: how long that takes is the machine's business
  // (2 s on a laptop, 21 s on a busy CI runner).
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const builds = new Builds({ workers: 1, wallMs: 60_000, memoryMb: 128 });
  try {
    await assert.rejects(builds.typecheck({ "bot.ts": BOMB }), (error: unknown) =>
      error instanceof BundleError && /^The check used too much memory:\nIt needed over 128 MB/.test(error.message) && error.problems.length === 1);
    assert.deepEqual(await builds.typecheck({ "bot.ts": TEMPLATE }), []);
    assert.deepEqual((await builds.typecheck({ "bot.ts": `export const n: number = "x"; export default {};` })).map(({ file, line }) => [file, line]), [["bot.ts", 1]]);
  } finally {
    await builds.close();
  }
});

test("typechecks run side by side on the pool's workers, and bundles beside them", async t => {
  // The time limit runs on the test's clock, so a busy CI runner's cold starts never reach it. The bomb holds its
  // worker for seconds before its memory runs out (over a minute on a busy runner), until the test ends its time.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const builds = new Builds({ workers: 2, wallMs: 60_000, memoryMb: 512 });
  try {
    // Both workers started, and the library parsed on each (a cold start is slow on a busy machine).
    await Promise.all([builds.typecheck({ "bot.ts": TEMPLATE }), builds.typecheck({ "bot.ts": TEMPLATE })]);
    let stopped = false;
    const bomb = builds.typecheck({ "bot.ts": BOMB }).finally(() => { stopped = true; });
    bomb.catch(() => {});
    // The bomb holds one worker; the other serves these, and esbuild bundles meanwhile.
    assert.deepEqual(await builds.typecheck({ "bot.ts": TEMPLATE }), []);
    assert.match(await builds.bundle({ "bot.ts": TEMPLATE }, "bot.ts"), /__bot/);
    assert.equal(stopped, false);
    t.mock.timers.tick(60_000);
    await assert.rejects(bomb, /took too long:\nIt ran past 60 s/);
  } finally {
    await builds.close();
  }
});

test("bundles report esbuild's problems as a BundleError", async () => {
  const builds = new Builds();
  await assert.rejects(builds.bundle({ "bot.ts": `export default { message() {` }, "bot.ts"), (error: unknown) =>
    error instanceof BundleError && error.message.startsWith("The bot does not build") && error.problems[0].file === "bot.ts" && error.problems[0].line === 1);
  await assert.rejects(builds.bundle({ "bot.ts": `import "./missing";` }, "bot.ts"), /Cannot find "\.\/missing" among the bot's files/);
  await assert.rejects(builds.bundle({ "lib.ts": "" }, "bot.ts"), /No entry/);
});

test("a bundle for its size makes no map, and its script is the one a mapped bundle makes", async () => {
  const builds = new Builds({ workers: 0 });
  const sources = { "bot.ts": `${TEMPLATE}\nexport { words } from "./lib/words.ts";\n`, "lib/words.ts": "export const words = `one\ntwo`;\n" };
  const mapped = await builds.bundleMapped(sources, "bot.ts");
  assert.equal(await builds.bundle(sources, "bot.ts"), mapped.script);
  assert.deepEqual(JSON.parse(mapped.sourceMap).sources.sort(), ["bot.ts", "lib/words.ts"]);
  assert.doesNotMatch(mapped.script, /sourceMappingURL/);
});

test("the files' total size limit is checked before any work, with no per-file cap", async () => {
  const builds = new Builds({ workers: 0 });
  const file = "//".padEnd(512 * 1024, "x");
  const sources = Object.fromEntries(Array.from({ length: Math.ceil(BUNDLE_LIMITS.totalBytes / file.length) + 1 }, (_, index) => [`f${index}.ts`, file]));
  sources["bot.ts"] = "export default {};";
  assert.equal(BUNDLE_LIMITS.totalBytes, 2.5 * 1024 * 1024);
  const words = "The bot's files are too big. They're 513 KB over the 2.5 MB a bot's files can be. " +
    "The biggest are f0.ts (512 KB), f1.ts (512 KB) and f2.ts (512 KB). Make its code smaller, or drop files it doesn't need.";
  const error = { name: "BundleError", message: `Too large:\n${words}`, problems: [{ message: words }] };
  // With no workers, a typecheck that got past the limits would wait forever.
  await assert.rejects(builds.typecheck(sources), error);
  await assert.rejects(builds.bundle(sources, "bot.ts"), error);
  const nonText = { "bot.ts": 123 } as unknown as Record<string, string>;
  await assert.rejects(builds.bundle(nonText, "bot.ts"), { name: "BundleError", message: "Not text:\nA bot's files must be text." });
  // A single large file well past the old 512 KiB per-file limit bundles cleanly when within totalBytes.
  const largeSingle = `export default {};\n// ${"x".repeat(600 * 1024)}\n`;
  assert.match(await builds.bundle({ "bot.ts": largeSingle }, "bot.ts"), /export/);
});

test("the files' total refusal groups modules and names the three biggest parts, with ties by name", () => {
  const files = {
    "lib/beta/index.ts": "x".repeat(768 * 1024 + 1),
    "lib/zed/index.ts": "x".repeat(600 * 1024),
    "lib/alpha/index.ts": "x".repeat(768 * 1024 + 1),
    "lib/zed/nested/other.ts": "x".repeat(600 * 1024),
    "bot.ts": "x".repeat(80 * 1024),
  };
  assert.equal(filesTooBigWords(files),
    "The bot's files are too big. They're 257 KB over the 2.5 MB a bot's files can be. " +
    "The biggest are lib/zed/ (1.2 MB), lib/alpha/ (768 KB) and lib/beta/ (768 KB). Drop a module it doesn't use, or make its own code smaller.");
});

test("the files' total refusal rounds sizes for one or two parts", () => {
  const mb = 1024 * 1024;
  assert.equal(filesTooBigWords({ "bot.ts": "x".repeat(3 * mb) }),
    "The bot's files are too big. They're 512 KB over the 2.5 MB a bot's files can be. " +
    "The biggest is bot.ts (3 MB). Make its code smaller, or drop files it doesn't need.");
  const oneMbOver = { "bot.ts": "x".repeat(BUNDLE_LIMITS.totalBytes + mb) };
  assert.equal(filesTooBigWords(oneMbOver),
    "The bot's files are too big. They're 1 MB over the 2.5 MB a bot's files can be. " +
    "The biggest is bot.ts (3.5 MB). Make its code smaller, or drop files it doesn't need.");
  assert.equal(filesTooBigWords({ ...oneMbOver, "lib/helper.ts": "x" }),
    "The bot's files are too big. They're 1.1 MB over the 2.5 MB a bot's files can be. " +
    "The biggest are bot.ts (3.5 MB) and lib/helper.ts (1 KB). Make its code smaller, or drop files it doesn't need.");
});

/** Main's all-in-one template (tests/template-harness.ts ALL_IN_ONE) with files added under lib/, until its files add up to `bytes`. */
async function allInOneOf(bytes: number) {
  const { files } = await assembleTemplate(ALL_IN_ONE);
  const own = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(own < bytes, `${own} bytes already`);
  for (let left = bytes - own, n = 0; left > 0; n++) {
    const size = Math.min(left, 200 * 1024);
    const head = `export const part${n} = 0;\n`;
    files[`lib/extra/part${n}.ts`] = size > head.length ? head.padEnd(size, " ") : " ".repeat(size);
    left -= size;
  }
  assert.equal(Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0), bytes);
  return files;
}

test("the all-in-one with every page is within the files' total and loads, whatever the catalog weighs; past 2.5 MiB is refused as before", async () => {
  const builds = new Builds({ workers: 0 });
  // Held to the limits themselves, never to a measured size that each batch growing the catalog would have to move.
  // Notes and pages count in use_template's total (sizeProblems); the bundle's own check sees the code alone. Measured
  // 2026-11-19 with the staff and fun batches' pages: 2,245,830 bytes, a load of 1,175,051 characters, 25 forms.
  const { files } = await assembleTemplate(ALL_IN_ONE);
  const own = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(own <= BUNDLE_LIMITS.totalBytes, `${own} bytes`);
  assert.deepEqual(sizeProblems(files), []);
  assert.equal(await pastLimit(files, ALL_IN_ONE, []), null);
  // The line itself: the all-in-one filled to the total exactly passes both checks, and one byte more is refused by both.
  const full = await allInOneOf(BUNDLE_LIMITS.totalBytes);
  assert.equal(filesTooBigWords(full), null);
  assert.deepEqual(sizeProblems(full), []);
  assert.equal(typeof await builds.bundle(codeOf(full), "bot.ts"), "string");
  const over = await allInOneOf(BUNDLE_LIMITS.totalBytes + 1);
  const words = filesTooBigWords(over);
  assert.ok(words);
  assert.match(words, /^The bot's files are too big\. They're 1 KB over the 2\.5 MB a bot's files can be\./);
  assert.deepEqual(sizeProblems(over), [words]);
  await assert.rejects(builds.bundle(over, "bot.ts"), { name: "BundleError", message: `Too large:\n${words}` });
});

test("bundleBot says a script too big to run in words, before the sandbox can refuse it as oversized", async () => {
  // Seven files of 230,000 characters, each within a file's limit and together within the files' total: bundled, past
  // what v8-exec takes. bundleBot refuses before any load, so no sandbox is needed.
  const parts = Array.from({ length: 7 }, (_, n) => [`big${n}.ts`, `export const big${n} = "${"x".repeat(230_000)}";\n`] as const);
  const sources = { ...Object.fromEntries(parts), "bot.ts": `${parts.map((_, n) => `import { big${n} } from "./big${n}.ts";`).join("\n")}\nexport default { async message() { return [${parts.map((_, n) => `big${n}`).join(", ")}].length; } };\n` };
  const refused = await bundleBot(sources, "bot.ts").then(() => assert.fail("bundled"), (error: unknown) => error);
  assert.ok(refused instanceof BundleError);
  assert.match(refused.message, new RegExp(`^Too large:\\nThe bot is too big to run\\. Its bundled code comes to [\\d,]+ characters with the runtime's, and the sandbox takes ${SANDBOX_LIMITS.codeCharacters.toLocaleString("en-US")} at most\\. Make it smaller, with fewer modules or less code of its own\\.$`));
  assert.doesNotMatch(refused.message, /oversized/i);
});

test("the typecheck reads only the bot's files, the SDK and the standard library: paths climbing out reach nothing", async () => {
  const climb = `..${LIB_DIR}`; // from /bot to LIB_DIR
  const source = `
    /// <reference path="../../../../etc/passwd" />
    /// <reference path="${climb}/../package.json" />
    /// <reference path="${LIB_DIR}/../../typescript/package.json" />
    /// <reference path="${LIB_DIR}/lib.dom.d.ts" />
    import passwd from "../../../../etc/passwd";
    import pkg from "${climb}/../package.json";
    import other from "${LIB_DIR}/../../typescript/package.json";
    export const values: number[] = [passwd, pkg, other];
    export const title = document.title;
    export default {};`;
  const sys = ts.sys as unknown as Record<string, (path: string) => unknown>;
  const asked: string[] = [];
  const originals = Object.fromEntries(["readFile", "fileExists", "directoryExists", "getDirectories", "realpath"].map(name => [name, sys[name]]));
  for (const [name, original] of Object.entries(originals)) {
    if (original) sys[name] = (path: string, ...rest: unknown[]) => { asked.push(path); return (original as (...args: unknown[]) => unknown).call(ts.sys, path, ...rest); };
  }
  let problems;
  try { problems = checkTypes({ "bot.ts": source }); } finally { Object.assign(sys, originals); }
  const outside = asked.filter(path => !posix.normalize(path).startsWith(`${LIB_DIR}/`));
  assert.deepEqual(outside, []);
  const text = JSON.stringify(problems);
  // Nothing of the files outside: not their contents, nor (as a JSON import's type) their keys.
  for (const leak of ["root:", "devDependencies", "\"typescript\"", "Apache"]) assert.ok(!text.includes(leak), `${leak} in ${text}`);
  const messages = problems.map(problem => problem.message);
  // Each reference and import outside is reported missing.
  assert.deepEqual(problems.filter(problem => /^(File '.*' not found|Could not resolve the path)/.test(problem.message)).map(problem => problem.line), [2, 3, 4], text);
  assert.deepEqual(problems.filter(problem => problem.message.startsWith("Cannot find module")).map(problem => problem.line), [6, 7, 8], text);
  // lib.dom.d.ts is the library's, so it may be referenced, and then document is there.
  assert.ok(!messages.some(message => message.includes("'document'")), text);
});

test("the typecheck's host reads from disk only paths that normalize to inside the standard library's directory", () => {
  assert.equal(libPath(`${LIB_DIR}/lib.es2023.d.ts`), `${LIB_DIR}/lib.es2023.d.ts`);
  assert.equal(libPath(`${LIB_DIR}/./x/../lib.es5.d.ts`), `${LIB_DIR}/lib.es5.d.ts`);
  for (const outside of [`${LIB_DIR}/../../package.json`, `${LIB_DIR}/../package.json`, `${LIB_DIR}`, `${LIB_DIR}-x/a.d.ts`, `${LIB_DIR}x.d.ts`, "/etc/passwd", "/bot/../../etc/passwd", `/bot/..${LIB_DIR}/../package.json`]) {
    assert.equal(libPath(outside), undefined, outside);
  }
});

test("incremental typecheck tracks cross-file edits, missing modules, and switching between bots accurately", async () => {
  const builds = new Builds({ workers: 1 });
  try {
    // 1. Clean multi-file bot A.
    const botA = {
      "lib/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "bot.ts": `import { add } from "./lib/math.ts";\nexport const sum: number = add(1, 2);\nexport default {};\n`,
    };
    assert.deepEqual(await builds.typecheck(botA), []);

    // 2. Edit imported file lib/math.ts to return string while bot.ts is unchanged: must flag bot.ts line 2.
    const botABroken = {
      ...botA,
      "lib/math.ts": "export function add(a: number, b: number): string { return `${a}${b}`; }\n",
    };
    const broken = await builds.typecheck(botABroken);
    assert.equal(broken.length, 1);
    assert.equal(broken[0].file, "bot.ts");
    assert.equal(broken[0].line, 2);

    // 3. Switch to an unrelated bot B with a missing import, then add the module while bot.ts stays unchanged.
    const botBMissing = {
      "bot.ts": `import { label } from "./meta.ts";\nexport const title: string = label;\nexport default {};\n`,
    };
    const missing = await builds.typecheck(botBMissing);
    assert.equal(missing.length, 1);
    assert.equal(missing[0].file, "bot.ts");
    assert.match(missing[0].message, /Cannot find module/);

    const botBFixed = {
      ...botBMissing,
      "meta.ts": `export const label = "hello";\n`,
    };
    assert.deepEqual(await builds.typecheck(botBFixed), []);

    // 4. Switch back to bot A (fixed): must still typecheck cleanly with zero stale diagnostics.
    assert.deepEqual(await builds.typecheck(botA), []);
  } finally {
    await builds.close();
  }
});

test("Builds.typecheck caches completed results by content hash and deduplicates in-flight calls (without caching errors)", async () => {
  const builds = new Builds({ workers: 1, wallMs: 1_500, memoryMb: 512 });
  try {
    assert.deepEqual(BUILD_LIMITS, { wallMs: 30_000, memoryMb: 512 });
    const sources = {
      "bot.ts": `export const bad: number = "oops";\nexport default {};\n`,
    };
    // Concurrent identical requests deduplicate in-flight and return identical results.
    const [first, second] = await Promise.all([builds.typecheck(sources), builds.typecheck(sources)]);
    assert.equal(first.length, 1);
    assert.deepEqual(second, first);

    // Close idle worker: a cached repeat must still resolve in ~0 ms without spawning or invoking a worker!
    await builds.close();
    const t0 = performance.now();
    const cached = await builds.typecheck(sources);
    const repeatMs = performance.now() - t0;
    assert.deepEqual(cached, first);
    assert.ok(repeatMs < 20, `expected cache hit in <20 ms, took ${repeatMs.toFixed(1)} ms`);

    // Errors (timeout / BundleError) must NOT be cached: a subsequent bomb call must still fail via worker.
    await assert.rejects(builds.typecheck({ "bot.ts": BOMB }), /The check took too long/);
    await assert.rejects(builds.typecheck({ "bot.ts": BOMB }), /The check took too long/);
  } finally {
    await builds.close();
  }
});
