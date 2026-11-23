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
import { BUNDLE_LIMITS, Builds, BundleError, codeOf } from "../src/runtime/build.ts";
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

test("a bot's files add up to at most BUNDLE_LIMITS.totalBytes (with no per-file cap), checked before any work", async () => {
  const builds = new Builds({ workers: 0 });
  const file = "//".padEnd(512 * 1024, "x");
  const sources = Object.fromEntries(Array.from({ length: Math.ceil(BUNDLE_LIMITS.totalBytes / file.length) + 1 }, (_, index) => [`f${index}.ts`, file]));
  sources["bot.ts"] = "export default {};";
  assert.equal(BUNDLE_LIMITS.totalBytes, 2.5 * 1024 * 1024);
  // With no workers, a typecheck that got past the limits would wait forever.
  await assert.rejects(builds.typecheck(sources), /^BundleError: Too large:\nA bot's files add up to at most 2621440 bytes$/m);
  await assert.rejects(builds.bundle(sources, "bot.ts"), /A bot's files add up to at most 2621440 bytes/);
  // A single large file well past the old 512 KiB per-file limit bundles cleanly when within totalBytes.
  const largeSingle = `export default {};\n// ${"x".repeat(600 * 1024)}\n`;
  assert.match(await builds.bundle({ "bot.ts": largeSingle }, "bot.ts"), /export/);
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
  assert.deepEqual(sizeProblems(full), []);
  assert.equal(typeof await builds.bundle(codeOf(full), "bot.ts"), "string");
  const over = await allInOneOf(BUNDLE_LIMITS.totalBytes + 1);
  assert.deepEqual(sizeProblems(over), [`The files add up to ${BUNDLE_LIMITS.totalBytes + 1} bytes: a bot's are ${BUNDLE_LIMITS.totalBytes} at most`]);
  await assert.rejects(builds.bundle(over, "bot.ts"), /^BundleError: Too large:\nA bot's files add up to at most 2621440 bytes$/m);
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
