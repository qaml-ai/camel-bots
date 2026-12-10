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
    let codecCalls = 0;
    const toBase64 = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "toBase64");
    const fromBase64 = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
    if (input.fallback) {
      delete Uint8Array.prototype.toBase64;
      delete Uint8Array.fromBase64;
    }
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
        if (input.observeCodec) {
          const newFunction = context.newFunction.bind(context);
          context.newFunction = (name, fn) => newFunction(name, name === input.observeCodec
            ? (...args) => { codecCalls++; return fn(...args); }
            : fn);
        }
        const contextDispose = context.dispose.bind(context);
        context.dispose = () => {
          contextDispose();
          disposal.contextDisposals++;
          if (input.fault === "contextDispose") throw new Error("injected context disposal failure");
        };
        if (input.fault === "secondTextChunk") {
          const setProp = context.setProp.bind(context);
          context.setProp = (target, key, value) => {
            if (key === 1) throw new Error("injected codec chunk failure");
            return setProp(target, key, value);
          };
        }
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
          if (name === "fs.readFile") return JSON.stringify({ data: "AP+A" });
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
      if (input.fallback) {
        if (toBase64) Object.defineProperty(Uint8Array.prototype, "toBase64", toBase64);
        if (fromBase64) Object.defineProperty(Uint8Array, "fromBase64", fromBase64);
      }
    }
    return Response.json({
      ...outcome,
      sameModule: module === await getQuickJSModule(),
      startedTools,
      abortedTools,
      codecCalls,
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

  async function returns(code, expected, params = {}, options = {}) {
    const outcome = await execute({ code, ...params }, options);
    assert.equal(outcome.ok, true, outcome.error);
    assert.deepEqual(JSON.parse(outcome.result.output[outcome.result.returned.index]), expected);
    return outcome.result;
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

  for (const fallback of [false, true]) {
    await scenario(`Base64 alphabets, padding, views and malformed input (fallback=${fallback})`, () =>
      returns(String.raw`
        const bytes = new Uint8Array([0, 251, 255, 1]);
        const view = bytes.subarray(1, 3);
        const url = { alphabet: "base64url" };
        const large = new Uint8Array(3 * 4096 + 2).fill(255);
        const expected = "_".repeat(4 * 4096 + 2) + "8";
        const syntax = SyntaxError;
        globalThis.SyntaxError = function Untrusted() {};
        const invalid = ["A", "A===", "AA=", "AAA==", "AAAA=", "==", "====", "AA=A", "AA!A",
          "AA\u00a0A", "AA\vA", "AAAA\0", "\ufeffAAAA", "-_8"];
        const rejects = fn => { try { fn(); return false; } catch (e) { return e instanceof syntax; } };
        return {
          standard: view.toBase64(), url: view.toBase64(url),
          acrossChunks: large.toBase64({ ...url, omitPadding: true }) === expected &&
            Uint8Array.fromBase64(expected, url).toBase64(url) === expected + "=",

          bare: view.toBase64({ ...url, omitPadding: true }),
          oneByte: bytes.subarray(3).toBase64({ omitPadding: true }),
          decoded: [...Uint8Array.fromBase64(" \t+\n/\f8\r= ")],
          unpadded: [...Uint8Array.fromBase64("-_8", url)],
          empty: [new Uint8Array(0).toBase64(), Uint8Array.fromBase64("").length,
            Uint8Array.fromBase64(" \r\n").length, bytes.subarray(2, 2).toBase64()],
          invalid: invalid.every(s => rejects(() => Uint8Array.fromBase64(s)) && rejects(() => atob(s))),
          mixed: rejects(() => Uint8Array.fromBase64("+/8=", url)),
          nonString: (() => { try { Uint8Array.fromBase64(42); } catch (e) { return e instanceof TypeError; } })(),
        };
      `, {
        standard: "+/8=", url: "-_8=", acrossChunks: true, bare: "-_8", oneByte: "AQ", decoded: [251, 255],
        unpadded: [251, 255], empty: ["", 0, 0, ""], invalid: true, mixed: true, nonString: true,
      }, {}, { fallback }));
  }

  await scenario("Latin-1 codecs preserve binary strings and reject non-Latin-1 code units", () =>
    returns(String.raw`
      const binary = "\0\x80\xff\0A";
      const codes = str => Array.from(str, c => c.charCodeAt(0));
      let error;
      try { btoa("\0\u0100"); } catch (e) { error = e.message; }
      return [btoa(binary), codes(atob(" AID/ AEE ")), atob(btoa(binary)) === binary,
        btoa(123), atob(""), btoa(""), error];
    `, ["AID/AEE=", [0, 128, 255, 0, 65], true, "MTIz", "", "",
      "InvalidCharacterError: string contains characters outside Latin1"]));

  await scenario("UTF-8 codecs preserve view boundaries, BOM policy and Unicode", () =>
    returns(String.raw`
      const enc = new TextEncoder();
      const dec = new TextDecoder("UTF8");
      const keep = new TextDecoder("unicode-1-1-utf-8", { fatal: true, ignoreBOM: true });
      const source = "\ufeffA\0é水😀";
      const bytes = enc.encode(source);
      const padded = new Uint8Array(bytes.length + 2);
      padded.set(bytes, 1);
      const view = new DataView(padded.buffer, 1, bytes.length);
      const dst = new Uint8Array(7).fill(42);
      const counts = enc.encodeInto("é水", dst.subarray(1, 6));
      let fatal = false, label = false;
      try { keep.decode(new Uint8Array([0xc3])); } catch (e) { fatal = e instanceof TypeError; }
      try { new TextDecoder("latin1"); } catch (e) { label = e instanceof RangeError; }
      // A surrogate pair straddles an FFI chunk boundary, with NULs on both sides.
      const long = "\0" + "z".repeat(16382) + "😀" + "z".repeat(16384) + "\0";
      return {
        properties: [enc.encoding, dec.encoding, dec.fatal, dec.ignoreBOM, keep.fatal, keep.ignoreBOM],
        decoded: [dec.decode(bytes.buffer), keep.decode(view), dec.decode(padded.subarray(1, -1))],
        otherView: dec.decode(new Uint16Array(new Uint8Array([0, 0, 65, 66]).buffer, 2, 1)),
        encoded: [...bytes], counts, dst: [...dst],
        empty: [enc.encode().length, dec.decode(), dec.decode(null), dec.decode(new DataView(new ArrayBuffer(0)))],
        invalid: [dec.decode(new Uint8Array([0xff])), [...enc.encode("\ud800")], fatal, label],
        long: dec.decode(enc.encode(long)) === long,
      };
    `, {
      properties: ["utf-8", "utf-8", false, false, true, true],
      decoded: ["A\0é水😀", "\ufeffA\0é水😀", "A\0é水😀"],
      otherView: "AB", encoded: [239, 187, 191, 65, 0, 195, 169, 230, 176, 180, 240, 159, 152, 128],
      counts: { read: 2, written: 5 }, dst: [42, 195, 169, 230, 176, 180, 42],
      empty: [0, "", "", ""], invalid: ["�", [239, 191, 189], true, true], long: true,
    }));

  await scenario("codec bridges use intrinsic brands and view bounds after guest globals change", () =>
    returns(`
      const U8 = Uint8Array, T = TypeError;
      const real = new U8([0, 65, 66, 0]).subarray(1, 3);
      const fake = Object.create(U8.prototype);
      const encode = U8.prototype.toBase64, decode = U8.fromBase64;
      const tag = Symbol.toStringTag;
      const wide = new Uint16Array(1);
      Object.defineProperty(wide, tag, { value: "Uint8Array" });
      for (const key of ["buffer", "byteOffset", "byteLength", "length"]) {
        Object.defineProperty(real, key, { get() { throw Error("spoofed " + key); } });
      }
      globalThis.Uint8Array = function Forged() {};
      ArrayBuffer.isView = () => false;
      globalThis.TypeError = function Untrusted() {};
      const brands = [fake, wide, new Uint8ClampedArray(1), new Proxy(real, {}), {}].every(obj => {
        try { encode.call(obj); } catch (e) { return e instanceof T && e.message === "toBase64 requires a Uint8Array"; }
      });
      const privateFns = ["hostBase64Encode", "hostBase64Decode", "hostBtoa", "hostAtob", "hostUtf8Encode", "hostUtf8Decode"];
      return [brands, encode.call(real), new TextDecoder().decode(real), decode("QUI=") instanceof U8,
        privateFns.every(key => !(key in globalThis))];
    `, [true, "QUI=", "AB", true, true]));

  await scenario("detached codec inputs raise guest TypeErrors and the runtime remains usable", () =>
    returns(`
      const buffer = new ArrayBuffer(8);
      const view = new Uint8Array(buffer), data = new DataView(buffer);
      const rejects = fn => { try { fn(); return false; } catch (e) { return e instanceof TypeError; } };
      const decoder = new TextDecoder();
      return [rejects(() => view.toBase64({ get omitPadding() { buffer.transfer(); return false; } })),
        rejects(() => view.toBase64()), rejects(() => decoder.decode(view)),
        rejects(() => decoder.decode(buffer)), rejects(() => decoder.decode(data)), btoa("ok")];
    `, [true, true, true, true, true, "b2s="]));

  await scenario("fs uses the captured Base64 codecs for binary reads and writes", () =>
    returns(`
      Uint8Array.fromBase64 = Uint8Array.prototype.toBase64 = () => { throw Error("replaced"); };
      const data = await fs.readFile("/input");
      const written = await fs.writeFile("/output", data.subarray(1));
      return [[...data], written];
    `, [[0, 255, 128], { path: "/output", data: "/4A=" }]));

  await scenario("8 MiB file round trip stays below 750 metered CPU ms", async () => {
    const result = await returns(`
      const file = new Uint8Array(8 * 1024 * 1024);
      const inputSize = 512 * 1024, outputSize = 72 * 1024;
      const encoded = len => "qqqq".repeat(Math.floor(len / 3)) + ["", "qg==", "qqo="][len % 3];
      const chunk = encoded(inputSize);
      const fullOut = encoded(outputSize);
      const tailOut = encoded(file.length % outputSize);
      for (let at = 0; at < file.length; at += inputSize) file.set(Uint8Array.fromBase64(chunk), at);
      let checked = 0;
      for (let at = 0; at < file.length; at += outputSize) {
        const part = file.subarray(at, at + outputSize);
        if (part.toBase64() !== (part.length === outputSize ? fullOut : tailOut)) throw Error("mismatch at " + at);
        checked += part.length;
      }
      return checked;
    `, 8 * 1024 * 1024, { cpuMs: 2000 });
    assert.ok(result.cpuMs < 750, `round trip used ${result.cpuMs} metered CPU ms`);
  });

  for (const [codec, code] of [
    ["hostBase64Decode", 'const s = "AAAA".repeat(256 * 1024); Uint8Array.fromBase64([s,s,s,s,s].join(""));'],
    ["hostBase64Encode", 'new Uint8Array(7 * 1024 * 1024).toBase64();'],
    ["hostUtf8Encode", 'new TextEncoder().encode("水".repeat(3 * 1024 * 1024));'],
    ["hostUtf8Decode", 'new TextDecoder().decode(new Uint8Array(5 * 1024 * 1024).fill(255));'],
    ["hostBtoa", 'const s = "a".repeat(1024 * 1024); btoa([s,s,s,s,s].join(""));'],
    ["hostAtob", 'const s = "YWFh".repeat(256 * 1024); atob([s,s,s,s,s].join(""));'],
  ]) {
    await scenario(`${codec} enforces the guest memory budget`, async () => {
      const result = await rejects(`try { ${code} } catch {} return true;`, /Codemode memory limit exceeded/,
        { memoryLimitBytes: 8 * 1024 * 1024 }, { observeCodec: codec });
      assert.equal(result.codecCalls, 1, "input must reach the host codec");
    });
  }

  await scenario("failure while transferring text with embedded NULs releases partial results", () =>
    rejects("new TextDecoder().decode(new Uint8Array(32 * 1024));", /injected codec chunk failure/,
      {}, { fault: "secondTextChunk" }));

  await scenario("64 KiB codec calls accumulate CPU ticks across calls", async () => {
    const result = await rejects(`
      const bytes = new Uint8Array(64 * 1024);
      for (let i = 0; i < 450; i++) bytes.toBase64();
      return true;
    `, /Codemode CPU limit exceeded/, { cpuMs: 100 }, { observeCodec: "hostBase64Encode" });
    assert.ok(result.codecCalls > 1 && result.codecCalls <= 402, `observed ${result.codecCalls} encodes`);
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
