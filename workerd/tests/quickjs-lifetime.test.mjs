// Exercise the production engine in real workerd. Checking the cached module and
// process output catches JS_FreeRuntime aborts even when executeInQuickJS catches
// the abort and otherwise returns the expected result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const WORKERD_DIR = fileURLToPath(new URL("..", import.meta.url));
const REPO_ROOT = path.dirname(WORKERD_DIR);
const WORKERD_BIN = process.env.WORKERD_BIN || path.join(REPO_ROOT, "node_modules/.bin/workerd");
const ABORT = /Aborted\(|gc_obj_list|JS_FreeRuntime|RuntimeError: (?:unreachable|memory access out of bounds)/i;

const workerSource = `
import { executeInQuickJS, getQuickJSModule } from "./src/quickjs-engine.ts";
export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/health") return new Response("ok");
    const input = await request.json();
    const module = await getQuickJSModule();
    const originalNewRuntime = module.newRuntime;
    const disposal = { runtimes: 0, contexts: 0, runtimeDisposals: 0, contextDisposals: 0 };
    module.newRuntime = function (...args) {
      const runtime = originalNewRuntime.apply(this, args);
      disposal.runtimes++;
      const runtimeDispose = runtime.dispose.bind(runtime);
      runtime.dispose = () => {
        runtimeDispose();
        disposal.runtimeDisposals++;
      };
      const newContext = runtime.newContext.bind(runtime);
      runtime.newContext = (...contextArgs) => {
        if (input.fault === "newContext") throw new Error("injected newContext failure");
        const context = newContext(...contextArgs);
        disposal.contexts++;
        const contextDispose = context.dispose.bind(context);
        context.dispose = () => {
          contextDispose();
          disposal.contextDisposals++;
          if (input.fault === "contextDispose") throw new Error("injected context disposal failure");
        };
        if (input.fault === "newString") {
          const newString = context.newString.bind(context);
          let first = true;
          context.newString = (...stringArgs) => {
            if (first) { first = false; throw new Error("injected newString failure"); }
            return newString(...stringArgs);
          };
        }
        return context;
      };
      if (input.fault === "setMemoryLimit") {
        const setMemoryLimit = runtime.setMemoryLimit.bind(runtime);
        let first = true;
        runtime.setMemoryLimit = (...limitArgs) => {
          if (first) { first = false; throw new Error("injected memory limit failure"); }
          return setMemoryLimit(...limitArgs);
        };
      }
      if (input.fault === "removeInterruptHandler") {
        const removeInterruptHandler = runtime.removeInterruptHandler.bind(runtime);
        runtime.removeInterruptHandler = () => {
          removeInterruptHandler();
          throw new Error("injected interrupt cleanup failure");
        };
      }
      return runtime;
    };
    const controller = new AbortController();
    let abortedTools = 0;
    let startedTools = 0;
    if (input.preAbort) controller.abort();
    let outcome;
    try {
      const result = await executeInQuickJS({
        params: { tools: [], ...input.params },
        signal: controller.signal,
        onOutputEvent: input.throwOutput ? () => { throw new Error("output callback failed"); } : undefined,
        dispatchTool: async (_id, name, args, signal) => {
          startedTools++;
          signal.addEventListener("abort", () => { abortedTools++; }, { once: true });
          if (input.abortOnTool) controller.abort();
          if (name === "hang") return await new Promise(() => {});
          if (name === "late") {
            await new Promise(resolve => setTimeout(resolve, 25));
            return JSON.stringify({ late: true });
          }
          if (name === "reject") throw new Error("tool failed");
          if (name === "invalidJson") return "{";
          return JSON.stringify(args);
        },
      });
      outcome = { ok: true, result };
    } catch (error) {
      outcome = { ok: false, error: String(error?.message ?? error) };
    } finally {
      module.newRuntime = originalNewRuntime;
    }
    return Response.json({
      ...outcome,
      sameModule: module === await getQuickJSModule(),
      startedTools,
      abortedTools,
      disposal,
    });
  },
};
`;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

test("QuickJS runtime cleanup in workerd", { timeout: 120_000 }, async t => {
  assert.ok(existsSync(WORKERD_BIN), `workerd binary missing: ${WORKERD_BIN}`);
  const dir = await mkdtemp(path.join(tmpdir(), "quickjs-lifetime-"));
  let process;
  let logs = "";
  t.after(async () => {
    if (process && process.exitCode === null) {
      const exited = once(process, "exit");
      process.kill("SIGTERM");
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });

  // Keep the same static WASM import and workerd execution environment as build.mjs.
  await build({
    stdin: { contents: workerSource, resolveDir: WORKERD_DIR, sourcefile: "quickjs-lifetime-worker.ts", loader: "ts" },
    outfile: path.join(dir, "worker.js"),
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["module", "main"],
    conditions: ["workerd", "worker", "browser", "import", "default"],
    plugins: [{
      name: "static-wasm",
      setup(builder) {
        builder.onResolve({ filter: /\.wasm$/ }, async args => {
          await copyFile(path.resolve(args.resolveDir, args.path), path.join(dir, "quickjs.wasm"));
          return { path: "./quickjs.wasm", external: true };
        });
      },
    }],
  });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  await writeFile(path.join(dir, "config.capnp"), `
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "main", worker = (
    modules = [
      (name = "worker.js", esModule = embed "worker.js"),
      (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
    ],
    compatibilityDate = "2026-04-01",
  ))],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "main")],
);
`);
  process = spawn(WORKERD_BIN, ["serve", path.join(dir, "config.capnp")], { stdio: ["ignore", "pipe", "pipe"] });
  process.stdout.on("data", chunk => { logs += String(chunk); });
  process.stderr.on("data", chunk => { logs += String(chunk); });
  let ready = false;
  for (let tries = 0; tries < 100; tries++) {
    try {
      if ((await fetch(`${base}/health`)).ok) { ready = true; break; }
    } catch {}
    if (process.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, `workerd failed to start: ${logs}`);

  async function execute(params, options = {}) {
    const response = await fetch(base, {
      method: "POST",
      body: JSON.stringify({ params, ...options }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, await response.clone().text());
    const outcome = await response.json();
    assert.equal(outcome.sameModule, true, `runtime teardown replaced the WASM module: ${JSON.stringify(outcome)}\n${logs}`);
    assert.equal(outcome.disposal.runtimeDisposals, outcome.disposal.runtimes,
      `every allocated runtime must be disposed: ${JSON.stringify(outcome)}`);
    assert.equal(outcome.disposal.contextDisposals, outcome.disposal.contexts,
      `every allocated context must be disposed: ${JSON.stringify(outcome)}`);
    assert.doesNotMatch(logs, ABORT, "QuickJS must tear down without a WASM abort");
    return outcome;
  }
  async function healthy() {
    const result = await execute({ code: 'return { healthy: true };' });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(JSON.parse(result.result.output[result.result.returned.index]), { healthy: true });
  }
  async function scenario(name, body) {
    await t.test(name, async () => {
      try { await body(); }
      finally { await healthy(); }
    });
  }
  async function rejects(code, expected, params = {}, options = {}) {
    const result = await execute({ code, ...params }, options);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(result.error, expected);
    return result;
  }

  await scenario("normal completion frees cyclic values and all host callback results", async () => {
    const result = await execute({ code: `
      const cycle = {}; cycle.self = cycle;
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const url = new URL("https://example.com/a?x=1");
      const date = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
      const number = new Intl.NumberFormat("en-US");
      const compiled = new Function("x", "return x + 1;\\n//# sourceURL=bot.js");
      return {
        result: compiled(41), byteLength: bytes.length, uuid: crypto.randomUUID().length,
        host: url.hostname, now: Date.now() > 0,
        date: date.format(new Date(0)), dateParts: date.formatToParts(new Date(0)).length,
        dateZone: date.resolvedOptions().timeZone,
        number: number.format(1234), numberParts: number.formatToParts(1234).length,
        numberLocale: number.resolvedOptions().locale,
        timeZones: Intl.supportedValuesOf("timeZone").length > 0,
      };
    ` });
    assert.equal(result.ok, true, result.error);
    const returned = JSON.parse(result.result.output[result.result.returned.index]);
    assert.equal(returned.result, 42);
    assert.equal(returned.byteLength, 16);
    assert.equal(returned.uuid, 36);
    assert.equal(returned.host, "example.com");
    assert.equal(returned.now, true);
    assert.equal(returned.dateZone, "UTC");
    assert.equal(returned.number, "1,234");
  });

  for (const [name, code, expected] of [
    ["ordinary thrown error", 'throw new Error("ordinary failure");', /ordinary failure/],
    ["rejected guest promise", 'return Promise.reject(new Error("rejected failure"));', /rejected failure/],
    ["throw fulfilled promise holding an object", 'throw Promise.resolve({ marker: "retained object" });', /Promise|retained object|Sandbox/],
    ["throw rejected promise holding an error", 'throw Promise.reject(new Error("retained rejection"));', /Promise|retained rejection|Sandbox/],
    ["throw pending promise", 'throw new Promise(() => {});', /Promise|Sandbox/],
    ["throw cyclic object", 'const error = {}; error.self = error; throw error;', /object|Sandbox/],
    ["throw object whose toJSON returns an object", 'throw { toJSON() { return { message: "serialized error" }; } };', /serialized error|object|Sandbox/],
    ["throw object whose message getter throws", 'throw { get message() { throw new Error("message getter"); } };', /Sandbox|message getter/],
    ["throw object whose toJSON throws", 'throw { toJSON() { throw new Error("toJSON failure"); } };', /object|Sandbox|toJSON failure/],
    ["host URL TypeError", 'new URL("not a URL");', /Invalid URL|Invalid url/],
    ["host Intl error", 'new Intl.NumberFormat("invalid_locale").format(1);', /locale|language|Invalid/i],
    ["host Intl date parts error", 'new Intl.DateTimeFormat("en-US").formatToParts(new Date(NaN));', /Invalid|time/i],
    ["host supported-values error", 'Intl.supportedValuesOf("invalid");', /Invalid|key/i],
    ["host compile syntax error", 'new Function("return (;\\n//# sourceURL=bot.js");', /SyntaxError|unexpected|expecting/i],
    ["finish callback throws while serializing returned value", 'return { toJSON() { throw new Error("return serialization"); } };', /return serialization/],
    ["CPU interrupt", 'while (true) {}', /CPU limit exceeded/],
    ["deep guest recursion", 'function recurse() { return recurse(); } recurse();', /stack|recursion/i],
    ["deep JSON parser recursion", 'JSON.parse("[".repeat(50000) + "]".repeat(50000));', /stack|recursion/i],
    ["deep host compiler recursion under stack cap", 'function recurse() { return new Function("r", "return r();\\n//# sourceURL=bot.js")(recurse); } recurse();', /stack|recursion|missing formal parameter/i],
    ["re-entrant host compiler depth cap", 'const body = { toString() { return new Function("x", body); } }; new Function("x", "return 1;\\n//# sourceURL=bot.js"); const trigger = () => new Function({ toString() { return trigger(); } }, "return 1;\\n//# sourceURL=bot.js"); trigger();', /stack|recursion/i],
    ["large allocation memory guard", 'new Uint8Array(128 * 1024 * 1024);', /memory limit exceeded/],
    ["ArrayBuffer.prototype.constructor escape guard", 'new (new ArrayBuffer(1).constructor)(128 * 1024 * 1024);', /memory limit exceeded/],
    ["TypedArray.prototype.constructor escape guard", 'new (new Uint8Array(0).constructor)(128 * 1024 * 1024);', /memory limit exceeded/],
    ["ArrayBuffer maxByteLength option guard", 'new ArrayBuffer(8, { maxByteLength: 128 * 1024 * 1024 });', /memory limit exceeded/],
    ["ArrayBuffer.prototype.resize guard", 'const ab = new ArrayBuffer(8, { maxByteLength: 1024 * 1024 }); ab.resize(128 * 1024 * 1024);', /memory limit exceeded/],
    ["ArrayBuffer.prototype.transfer guard", 'new ArrayBuffer(8).transfer(128 * 1024 * 1024);', /memory limit exceeded/],
    ["TypedArray.from guard", 'Uint8Array.from({ length: 128 * 1024 * 1024 });', /memory limit exceeded/],
    ["heap growth OOM", 'const values = []; for (;;) values.push({ item: "x".repeat(1024) });', /memory limit exceeded|out of memory/i],
  ]) {
    await scenario(name, () => rejects(code, expected, { cpuMs: 100, memoryLimitBytes: 8 * 1024 * 1024 }));
  }

  await scenario("output callback exception returns through QuickJS and releases the error", () =>
    rejects('console.log("hello");', /output callback failed/, {}, { throwOutput: true }));

  await scenario("awaited tools settle before runtime teardown", async () => {
    const result = await execute({ code: 'return await tools.echo({ answer: 42 });', tools: ["echo"] });
    assert.equal(result.ok, true, result.error);
    assert.deepEqual(JSON.parse(result.result.output[result.result.returned.index]), { answer: 42 });
    assert.equal(result.startedTools, 1);
    assert.equal(result.abortedTools, 1);
  });
  await scenario("rejected tool produces a guest error", () =>
    rejects('return await tools.reject({});', /tool failed/, { tools: ["reject"] }));
  await scenario("invalid tool JSON rejects the async continuation", () =>
    rejects('return await tools.invalidJson({});', /JSON|property|unexpected|expecting/i, { tools: ["invalidJson"] }));
  await scenario("guest throws after awaited tool", () =>
    rejects('const echoed = await tools.echo({}); throw new Error("after tool:" + JSON.stringify(echoed));', /after tool/, { tools: ["echo"] }));
  await scenario("unawaited tool remains undispatched and is released", async () => {
    const result = await rejects('tools.echo({}); return "done";', /Unawaited tool calls/, { tools: ["echo"] });
    assert.equal(result.startedTools, 0);
  });
  await scenario("unresolved promise times out without a tool", () =>
    rejects('await new Promise(() => {});', /timed out/, { timeoutMs: 20 }));
  await scenario("pending tool times out and receives abort", async () => {
    const result = await rejects('return await tools.hang({});', /timed out/, { tools: ["hang"], timeoutMs: 20 });
    assert.equal(result.startedTools, 1);
    assert.equal(result.abortedTools, 1);
  });
  await scenario("external abort while a tool is pending", async () => {
    const result = await rejects('return await tools.hang({});', /aborted/, { tools: ["hang"] }, { abortOnTool: true });
    assert.equal(result.startedTools, 1);
    assert.equal(result.abortedTools, 1);
  });
  await scenario("late tool response after timeout cannot reenter a disposed runtime", async () => {
    await rejects('return await tools.late({});', /timed out/, { tools: ["late"], timeoutMs: 5 });
    await new Promise(resolve => setTimeout(resolve, 50));
  });
  await scenario("pre-aborted run allocates no runtime", () =>
    rejects('return 42;', /aborted/, {}, { preAbort: true }));

  for (const [fault, message] of [
    ["setMemoryLimit", /injected memory limit failure/],
    ["newContext", /injected newContext failure/],
    ["newString", /injected newString failure/],
  ]) {
    await scenario(`setup failure at ${fault} releases resources`, () =>
      rejects('return 42;', message, {}, { fault }));
  }
  for (const fault of ["contextDispose", "removeInterruptHandler"]) {
    await scenario(`cleanup continues after ${fault} throws`, async () => {
      const outcome = await execute({ code: 'return 42;' }, { fault });
      assert.equal(outcome.ok, true, outcome.error);
    });
  }

  assert.doesNotMatch(logs, ABORT);
});
