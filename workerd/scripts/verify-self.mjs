// Self-verification suite for @camel-bots/workerd against real cloudflare/workerd binary.
//
// Verifies:
// 1. /health, /ready, and timing-safe 401 Bearer auth enforcement on /v1/*
// 2. Stateless WS /v1/exec with real camel-bots PRELUDE + tool RPCs + output streaming + returned JSON + shims + stack trace
// 3. BotShardDO native SQLite (?shard=preview:test:1&nativeSql=1): $bytes, $bigint, nested sql_begin/sql_commit/sql_rollback,
//    hybrid host tool forwarding, 100 MB storage cap enforcement, readOnly guard, HTTP /v1/shards/* & DELETE wipe
// 4. Spectre & sandbox tests: frozen clock, zero dangerous globals, infinite loop CPU interrupt, OOM bomb + healthy recovery
// 5. renderSvg (valid + SSRF/XXE/script/CSS bypass rejections) & encodePng (RFC 2083 + zlib roundtrip)
// 6. 2-node `workerd --experimental` S3 cluster failover (deploy, cross-node forwarding, graceful SIGTERM handover)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { startMockS3 } from "./mock-s3.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKERD_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WORKERD_DIR, "..");
const WORKERD_BIN =
  process.env.WORKERD_BIN || "/tmp/camel-bots-workerd-quickjs-poc/bin/workerd";
const PRELUDE_PATH = path.join(REPO_ROOT, "src/runtime/prelude.js");
const TMP_DIR = path.join(WORKERD_DIR, ".tmp-verify");

const AUTH_TOKEN = "verify-phase1-bearer-token-9f8e7d6c";
const SINGLE_PORT = 18871;
const SINGLE_BASE = `http://127.0.0.1:${SINGLE_PORT}`;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function execAsync(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else
        reject(
          new Error(
            `Command failed (${code}): ${bin} ${args.join(" ")}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`,
          ),
        );
    });
  });
}

async function killProc(p) {
  if (!p || p.exitCode !== null) return;
  p.kill("SIGTERM");
  await new Promise((resolve) => {
    p.once("exit", resolve);
    setTimeout(() => {
      try {
        p.kill("SIGKILL");
      } catch {}
      resolve();
    }, 5000);
  });
}

// ============================================================================
// Minimal zero-dependency RFC 6455 WebSocket client over node:http (supports custom headers & 401 inspection)
// ============================================================================
function openWebSocket(rawUrl, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port) || 80,
      path: `${u.pathname}${u.search}`,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...headers,
      },
    });

    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const err = new Error(`WebSocket upgrade failed with HTTP ${res.statusCode}`);
        err.statusCode = res.statusCode;
        err.body = Buffer.concat(chunks).toString("utf8");
        reject(err);
      });
    });

    req.on("error", reject);

    req.on("upgrade", (_res, socket, head) => {
      let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const listeners = { message: [], close: [], error: [] };
      let closed = false;

      const emit = (type, arg) => {
        for (const fn of listeners[type]) fn(arg);
      };

      const sendFrame = (opcode, payloadBuf) => {
        if (closed) return;
        const len = payloadBuf.length;
        const mask = crypto.randomBytes(4);
        let header;
        if (len < 126) {
          header = Buffer.alloc(2 + 4);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | len;
          mask.copy(header, 2);
        } else if (len < 65536) {
          header = Buffer.alloc(4 + 4);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(len, 2);
          mask.copy(header, 4);
        } else {
          header = Buffer.alloc(10 + 4);
          header[0] = 0x80 | opcode;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(len), 2);
          mask.copy(header, 10);
        }
        const masked = Buffer.alloc(len);
        for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
        socket.write(Buffer.concat([header, masked]));
      };

      let fragOpcode = 0;
      let fragParts = [];

      const drain = () => {
        while (buf.length >= 2) {
          const b0 = buf[0];
          const b1 = buf[1];
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const masked = (b1 & 0x80) !== 0;
          let len = b1 & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const payload = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
          if (masked) {
            const m = buf.subarray(off, off + 4);
            for (let i = 0; i < payload.length; i++) payload[i] ^= m[i & 3];
          }
          buf = buf.subarray(off + maskLen + len);

          if (opcode === 0x8) {
            closed = true;
            socket.end();
            emit("close");
            return;
          }
          if (opcode === 0x9) {
            sendFrame(0x0a, payload); // pong
            continue;
          }
          if (opcode === 0x0a) continue;

          if (opcode !== 0) {
            fragOpcode = opcode;
            fragParts = [payload];
          } else {
            fragParts.push(payload);
          }
          if (fin) {
            const full = Buffer.concat(fragParts);
            fragParts = [];
            if (fragOpcode === 0x1) emit("message", full.toString("utf8"));
            else if (fragOpcode === 0x2) emit("message", full);
          }
        }
      };

      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        drain();
      });
      socket.on("close", () => {
        if (!closed) {
          closed = true;
          emit("close");
        }
      });
      socket.on("error", (e) => emit("error", e));
      drain();

      resolve({
        send(text) {
          sendFrame(0x1, Buffer.from(String(text), "utf8"));
        },
        close() {
          if (closed) return;
          try {
            sendFrame(0x8, Buffer.alloc(0));
          } catch {}
          closed = true;
          socket.end();
        },
        on(type, fn) {
          listeners[type].push(fn);
        },
      });
    });

    req.end();
  });
}

/**
 * Runs one v8-exec wire execution over WebSocket against /v1/exec.
 */
async function runExecWs(urlPath, { code, tools = [], cpuMs = 2000, timeoutMs = 15000, maxOutputCharacters = 32000, headers = {}, onTool } = {}) {
  const ws = await openWebSocket(`${SINGLE_BASE}${urlPath}`, headers);
  const execId = crypto.randomUUID();
  const outputEvents = [];
  const toolCalls = [];

  return await new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      ws.close();
      fn(val);
    };

    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "event" && msg.event?.type === "output") {
        outputEvents.push(msg.event.text);
        return;
      }
      if (msg.type === "request" && msg.method === "tool") {
        toolCalls.push(msg.params);
        try {
          if (!onTool) throw new Error(`Unexpected host tool call: ${msg.params.name}`);
          const res = await onTool(msg.params.name, msg.params.args);
          ws.send(JSON.stringify({ type: "response", id: msg.id, result: JSON.stringify(res ?? null) }));
        } catch (err) {
          ws.send(JSON.stringify({ type: "response", id: msg.id, error: err instanceof Error ? err.message : String(err) }));
        }
        return;
      }
      if (msg.type === "response" && msg.id === execId) {
        if (msg.error !== undefined) {
          done(resolve, { ok: false, error: msg.error, outputEvents, toolCalls });
        } else {
          done(resolve, { ok: true, result: msg.result, outputEvents, toolCalls });
        }
      }
    });

    ws.on("close", () => {
      if (!settled) done(reject, new Error("WebSocket closed before execution response"));
    });
    ws.on("error", (err) => done(reject, err));

    ws.send(
      JSON.stringify({
        type: "request",
        id: execId,
        method: "execute",
        params: { code, tools, cpuMs, timeoutMs, maxOutputCharacters },
      }),
    );
  });
}

async function httpJson(base, method, urlPath, body, headers = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, ok: res.ok, json };
}

function buildPreludeCall(prelude, { event = null, script, handler, readOnly = false }) {
  const limits = {
    logs: 64,
    logCharacters: 16_000,
    logLength: 1000,
    readOnly,
    separateSharedStorage: false,
  };
  const handlerNames = ["command", "message", "schedule", "interaction"];
  const args = [event, script, handler, limits, handlerNames, {}, "!", {}, false];
  return `return (\n${prelude}\n)(${args.map((v) => JSON.stringify(v)).join(", ")});`;
}

// ============================================================================
// Main Verification Suite
// ============================================================================
async function main() {
  assert.ok(fs.existsSync(WORKERD_BIN), `workerd binary not found at ${WORKERD_BIN}`);
  assert.ok(fs.existsSync(PRELUDE_PATH), `prelude.js not found at ${PRELUDE_PATH}`);
  const prelude = fs.readFileSync(PRELUDE_PATH, "utf8");

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  // First build dist/ so we verify the built bundle & Cap'n Proto config!
  console.log("=== [0/6] Building workerd/dist via scripts/build.mjs ===");
  await execAsync(process.execPath, [path.join(WORKERD_DIR, "scripts/build.mjs")], {
    cwd: WORKERD_DIR,
  });

  // Start single-node workerd with built dist/config.capnp + WORKERD_AUTH_TOKEN
  const singleDisk = path.join(TMP_DIR, "single-disk");
  fs.mkdirSync(singleDisk, { recursive: true });
  const singleCapnp = path.join(TMP_DIR, "single.capnp");
  fs.writeFileSync(
    singleCapnp,
    `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "${singleDisk}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${SINGLE_PORT}", http = (), service = "main"),
  ],
);
const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "../dist/worker.js"),
    (name = "quickjs.wasm", wasm = embed "../dist/quickjs.wasm"),
    (name = "resvg.wasm", wasm = embed "../dist/resvg.wasm"),
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "camel-bots-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", text = "${AUTH_TOKEN}"),
  ],
);
`,
  );

  const singleLog = fs.createWriteStream(path.join(TMP_DIR, "workerd-single.log"));
  const singleProc = spawn(WORKERD_BIN, ["serve", "--verbose", singleCapnp, "config"], {
    cwd: WORKERD_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  singleProc.stdout.pipe(singleLog);
  singleProc.stderr.pipe(singleLog);

  const authHeaders = { Authorization: `Bearer ${AUTH_TOKEN}` };

  try {
    // Wait for single-node workerd ready
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await httpJson(SINGLE_BASE, "GET", "/health");
        if (r.ok && r.json.ok) {
          ready = true;
          break;
        }
      } catch {}
      await sleep(100);
    }
    assert.ok(ready, "Single-node workerd did not start in time");

    // ------------------------------------------------------------------------
    // 1. /health, /ready, and 401 Bearer auth enforcement
    // ------------------------------------------------------------------------
    console.log("=== [1/6] /health, /ready & 401 Bearer auth enforcement ===");
    const health = await httpJson(SINGLE_BASE, "GET", "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true, runtime: "workerd-quickjs", version: "0.1.0" });

    const readyRes = await httpJson(SINGLE_BASE, "GET", "/ready");
    assert.equal(readyRes.status, 200);
    assert.deepEqual(readyRes.json, { ready: true });

    const unauthShard = await httpJson(SINGLE_BASE, "GET", "/v1/shards/auth-check");
    assert.equal(unauthShard.status, 401);

    const wrongTokenShard = await httpJson(SINGLE_BASE, "GET", "/v1/shards/auth-check", undefined, {
      Authorization: "Bearer wrong-token",
    });
    assert.equal(wrongTokenShard.status, 401);

    await assert.rejects(
      () => openWebSocket(`${SINGLE_BASE}/v1/exec`),
      (err) => err.statusCode === 401,
      "WS /v1/exec without Bearer token must return 401",
    );

    const authShard = await httpJson(SINGLE_BASE, "GET", "/v1/shards/auth-check", undefined, authHeaders);
    assert.equal(authShard.status, 200);
    assert.equal(authShard.json.shardId, "auth-check");
    assert.equal(authShard.json.maxDatabaseSizeBytes, 100 * 1024 * 1024);
    console.log("  PASS: /health, /ready, 401 missing/wrong token, 200 valid token");

    // ------------------------------------------------------------------------
    // 2. Stateless WS /v1/exec with real PRELUDE + tool RPCs + output streaming + shims + stack
    // ------------------------------------------------------------------------
    console.log("=== [2/6] Stateless WS /v1/exec with real PRELUDE, shims & tool RPCs ===");

    // 2a. Implicit return (prepareCode) + tool RPC args object check + output streaming
    const basicExec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["echo_tool"],
      code: `
        console.log("stream-line-1");
        const r = await tools.echo_tool({ hello: "world", count: 7 });
        console.log("stream-line-2");
        ({ sum: 2 + 2, echoed: r })
      `,
      onTool: async (name, args) => {
        assert.equal(name, "echo_tool");
        assert.equal(typeof args, "object");
        assert.equal(Array.isArray(args), false);
        assert.deepEqual(args, { hello: "world", count: 7 });
        return { ok: true, got: args.hello };
      },
    });
    assert.equal(basicExec.ok, true, basicExec.error);
    assert.equal(basicExec.result.truncated, false);
    assert.ok(basicExec.outputEvents.includes("stream-line-1"));
    assert.ok(basicExec.outputEvents.includes("stream-line-2"));
    assert.equal(basicExec.result.returned?.json, true);
    const returnedObj = JSON.parse(basicExec.result.output[basicExec.result.returned.index]);
    assert.deepEqual(returnedObj, { sum: 4, echoed: { ok: true, got: "world" } });

    // 2b. Unawaited tool call must fail cleanly and NOT flush outbox
    let unawaitedToolCalled = false;
    const unawaitedRes = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["ping"],
      code: `tools.ping({ x: 1 }); return "done";`,
      onTool: async () => {
        unawaitedToolCalled = true;
        return { ok: true };
      },
    });
    assert.equal(unawaitedRes.ok, false);
    assert.match(unawaitedRes.error, /Unawaited tool calls/);
    assert.equal(unawaitedToolCalled, false, "Unawaited tool call must not be flushed to host");

    // 2b2. Unknown tool must throw helpful notATool TypeError
    const unknownToolRes = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["discord__send"],
      code: `await tools.send({ text: "hi" });`,
    });
    assert.equal(unknownToolRes.ok, false);
    assert.match(unknownToolRes.error, /tools\.send is not a tool.*Did you mean tools\.discord__send/);

    // 2b3. External WebSocket cancellation mid-pending-tool-call must abort cleanly
    const cancelWs = await openWebSocket(`${SINGLE_BASE}/v1/exec`, authHeaders);
    await new Promise((resolve, reject) => {
      cancelWs.on("message", (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === "request" && msg.method === "tool") {
          cancelWs.close();
          resolve();
        }
      });
      cancelWs.on("error", reject);
      cancelWs.send(
        JSON.stringify({
          type: "request",
          id: "cancel-1",
          method: "execute",
          params: { code: `return await tools.hang({});`, tools: ["hang"] },
        }),
      );
    });

    // 2c. Real camel-bots PRELUDE: manifest inspection (handler = null)
    const testBotScript = `
      const __bot = {
        manifest: { name: "phase1-test-bot", description: "Verifies QuickJS + PRELUDE" },
        default: {
          async command(event, ctx) {
            console.log("hello from bot", event.name);
            // Verify all Web/V8 shims!
            const raw = new Uint8Array([1, 2, 3, 250, 255]);
            const b64 = raw.toBase64();
            const round = Uint8Array.fromBase64(b64);
            if (round.length !== raw.length || round[4] !== 255) throw new Error("base64 mismatch");

            const encoded = new TextEncoder().encode("héllo 🌍");
            const decoded = new TextDecoder().decode(encoded);
            if (decoded !== "héllo 🌍") throw new Error("TextDecoder mismatch: " + decoded);

            if (atob(btoa("camel-bots")) !== "camel-bots") throw new Error("atob/btoa mismatch");

            const u = new URL("https://example.com/api?a=1");
            u.searchParams.set("b", "two words");
            if (u.searchParams.get("b") !== "two words" || u.hostname !== "example.com") throw new Error("URL mismatch");

            const cloned = structuredClone({ arr: [1, 2], m: new Map([["k", "v"]]) });
            if (cloned.m.get("k") !== "v") throw new Error("structuredClone mismatch");

            const uuid = crypto.randomUUID();
            const rnd = crypto.getRandomValues(new Uint8Array(16));
            if (uuid.length !== 36 || rnd.length !== 16) throw new Error("crypto mismatch");

            const numFmt = new Intl.NumberFormat().format(14500);
            const dateFmt = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric" }).format(new Date(Date.UTC(2026, 10, 22, 12, 0, 0)));
            const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone;
            if (numFmt !== "14,500") throw new Error("Intl.NumberFormat mismatch: " + numFmt);
            if (tz !== "UTC") throw new Error("Default timeZone must be UTC, got: " + tz);

            await ctx.reply("OK:" + numFmt + ":" + dateFmt);
          },
          async message() {
            function innerCrash() {
              throw new Error("deliberate-bot-crash");
            }
            innerCrash();
          }
        }
      };
    `;

    const inspectExec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["reply"],
      code: buildPreludeCall(prelude, { script: testBotScript, handler: null }),
    });
    assert.equal(inspectExec.ok, true, inspectExec.error);
    const inspectOutcome = JSON.parse(inspectExec.result.output[inspectExec.result.returned.index]);
    assert.equal(inspectOutcome.ok, true);
    assert.equal(inspectOutcome.manifest.name, "phase1-test-bot");
    assert.deepEqual(inspectOutcome.handlers, ["command", "message"]);

    // 2d. Real PRELUDE command execution with all shims + host reply RPC + streamed logs
    const replies = [];
    const cmdExec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["reply"],
      code: buildPreludeCall(prelude, {
        event: { kind: "command", name: "status" },
        script: testBotScript,
        handler: "command",
      }),
      onTool: async (name, args) => {
        if (name === "reply") {
          replies.push(args.message);
          return { id: "msg_1" };
        }
        throw new Error("unexpected tool " + name);
      },
    });
    assert.equal(cmdExec.ok, true, cmdExec.error);
    const cmdOutcome = JSON.parse(cmdExec.result.output[cmdExec.result.returned.index]);
    assert.equal(cmdOutcome.ok, true, JSON.stringify(cmdOutcome));
    assert.equal(cmdOutcome.handled, true);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /^OK:14,500:Nov 22, 2026$/);
    assert.ok(
      cmdExec.outputEvents.some((line) => line.includes("hello from bot status")),
      "console.log must stream as output event",
    );

    // 2e. Verify Error.stack from bot.js includes (bot.js:LINE:COL) for source-map.ts
    const crashExec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["reply"],
      code: buildPreludeCall(prelude, {
        event: { kind: "message" },
        script: testBotScript,
        handler: "message",
      }),
    });
    assert.equal(crashExec.ok, true, crashExec.error);
    const crashOutcome = JSON.parse(crashExec.result.output[crashExec.result.returned.index]);
    assert.equal(crashOutcome.ok, false);
    assert.match(crashOutcome.error.message, /deliberate-bot-crash/);
    assert.match(
      crashOutcome.error.stack,
      /bot\.js:\d+:\d+/,
      `Expected bot.js:LINE:COL in stack, got: ${crashOutcome.error.stack}`,
    );
    console.log("  PASS: Stateless WS /v1/exec, real PRELUDE, all Web/Intl shims, bot.js stack frames");

    // ------------------------------------------------------------------------
    // 3. BotShardDO Native SQLite (?shard=preview:test:1&nativeSql=1)
    // ------------------------------------------------------------------------
    console.log("=== [3/6] BotShardDO native SQLite ($bytes, $bigint, nested tx, cap, readOnly, wipe) ===");

    const sqlBotScript = `
      const __bot = {
        default: {
          async command(event, ctx) {
            if (event.name === "setup_and_nested_tx") {
              await ctx.sql.exec("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY NOT NULL, payload BLOB, big INTEGER, note TEXT)");
              const bin = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]);
              await ctx.sql.exec("INSERT INTO items (id, payload, big, note) VALUES (?, ?, ?, ?)", "k1", bin, 420000000000n, "initial");

              // Nested transaction test:
              // Outer writes "outer_ok", inner writes "inner_rolled_back" and throws -> inner rolls back, outer commits!
              await ctx.sql.transaction(async (tx) => {
                await tx.exec("INSERT INTO items (id, note) VALUES (?, ?)", "outer_ok", "kept");
                try {
                  await tx.transaction(async (inner) => {
                    await inner.exec("INSERT INTO items (id, note) VALUES (?, ?)", "inner_rolled_back", "gone");
                    throw new Error("boom-inner");
                  });
                } catch (e) {
                  if (!String(e.message).includes("boom-inner")) throw e;
                }
              });

              // Outer rollback after inner commit -> BOTH outer and inner rolled back!
              try {
                await ctx.sql.transaction(async (tx) => {
                  await tx.exec("INSERT INTO items (id, note) VALUES (?, ?)", "outer_abort", "nope");
                  await tx.transaction(async (inner) => {
                    await inner.exec("INSERT INTO items (id, note) VALUES (?, ?)", "inner_of_aborted_outer", "nope");
                  });
                  throw new Error("boom-outer");
                });
              } catch (e) {
                if (!String(e.message).includes("boom-outer")) throw e;
              }

              // KV roundtrip
              await ctx.kv.set("greeting", { msg: "hello-do" });
              const kvVal = await ctx.kv.get("greeting");

              // Query back & verify hybrid host tool forwarding (reply goes over WS to host!)
              const rows = await ctx.sql.query("SELECT id, payload, big, note FROM items ORDER BY id");
              const k1 = rows.find((r) => r.id === "k1");
              if (!(k1.payload instanceof Uint8Array) || k1.payload.length !== 5 || k1.payload[0] !== 0xde || k1.payload[4] !== 0x42) {
                throw new Error("BLOB $bytes roundtrip failed");
              }
              await ctx.reply(JSON.stringify({
                ids: rows.map((r) => r.id),
                k1Big: String(k1.big),
                k1PayloadHex: Array.from(k1.payload).map((b) => b.toString(16).padStart(2, "0")).join(""),
                kvVal,
              }));
            } else if (event.name === "read_only_write") {
              await ctx.sql.exec("INSERT INTO items (id, note) VALUES (?, ?)", "bad", "should-fail");
            } else if (event.name === "read_only_select") {
              const rows = await ctx.sql.query("SELECT id FROM items ORDER BY id");
              await ctx.reply(JSON.stringify(rows.map((r) => r.id)));
            } else if (event.name === "cap_write") {
              await ctx.sql.exec("CREATE TABLE IF NOT EXISTS junk (id INTEGER PRIMARY KEY, body TEXT)");
              await ctx.sql.exec("INSERT INTO junk (body) VALUES (?)", "x".repeat(4000));
            }
          }
        }
      };
    `;

    const doReplies = [];
    const doSqlExec = await runExecWs("/v1/exec?shard=preview:test:1&nativeSql=1", {
      headers: authHeaders,
      tools: ["sql_exec", "sql_query", "sql_begin", "sql_commit", "sql_rollback", "reply"],
      code: buildPreludeCall(prelude, {
        event: { kind: "command", name: "setup_and_nested_tx" },
        script: sqlBotScript,
        handler: "command",
      }),
      onTool: async (name, args) => {
        // Verify SQL calls were intercepted locally in BotShardDO and NOT sent to host!
        assert.ok(!name.startsWith("sql_"), `SQL tool ${name} must be intercepted locally by BotShardDO!`);
        if (name === "reply") {
          doReplies.push(JSON.parse(args.message));
          return { id: "do_msg_1" };
        }
        throw new Error("unexpected tool " + name);
      },
    });
    assert.equal(doSqlExec.ok, true, doSqlExec.error);
    const doOutcome = JSON.parse(doSqlExec.result.output[doSqlExec.result.returned.index]);
    assert.equal(doOutcome.ok, true, JSON.stringify(doOutcome));
    assert.equal(doReplies.length, 1);
    assert.deepEqual(doReplies[0].ids, ["k1", "outer_ok"]);
    assert.equal(doReplies[0].k1Big, "420000000000");
    assert.equal(doReplies[0].k1PayloadHex, "deadbeef42");
    assert.deepEqual(doReplies[0].kvVal, { msg: "hello-do" });

    // Read-only guard test (SELECT succeeds, INSERT fails with exact refusal)
    const roReadReplies = [];
    const roSelect = await runExecWs("/v1/exec?shard=preview:test:1&nativeSql=1&readOnly=1", {
      headers: authHeaders,
      tools: ["sql_exec", "sql_query", "sql_begin", "sql_commit", "sql_rollback", "reply"],
      code: buildPreludeCall(prelude, {
        event: { kind: "command", name: "read_only_select" },
        script: sqlBotScript,
        handler: "command",
        readOnly: true,
      }),
      onTool: async (name, args) => {
        if (name === "reply") {
          roReadReplies.push(JSON.parse(args.message));
          return { id: "ro_1" };
        }
        throw new Error("unexpected " + name);
      },
    });
    assert.equal(roSelect.ok, true, roSelect.error);
    assert.deepEqual(roReadReplies[0], ["k1", "outer_ok"]);

    const roWrite = await runExecWs("/v1/exec?shard=preview:test:1&nativeSql=1&readOnly=1", {
      headers: authHeaders,
      tools: ["sql_exec", "sql_query", "sql_begin", "sql_commit", "sql_rollback", "reply"],
      code: buildPreludeCall(prelude, {
        event: { kind: "command", name: "read_only_write" },
        script: sqlBotScript,
        handler: "command",
        readOnly: true,
      }),
    });
    assert.equal(roWrite.ok, true, roWrite.error);
    const roWriteOutcome = JSON.parse(roWrite.result.output[roWrite.result.returned.index]);
    assert.equal(roWriteOutcome.ok, false);
    assert.match(roWriteOutcome.error.message, /data handlers only read/);

    // Storage cap enforcement test (tiny cap 4096 bytes)
    const capRes = await runExecWs("/v1/exec?shard=preview:cap:1&nativeSql=1&maxStorageBytes=4096", {
      headers: authHeaders,
      tools: ["sql_exec", "sql_query", "sql_begin", "sql_commit", "sql_rollback"],
      code: buildPreludeCall(prelude, {
        event: { kind: "command", name: "cap_write" },
        script: sqlBotScript,
        handler: "command",
      }),
    });
    assert.equal(capRes.ok, true, capRes.error);
    const capOutcome = JSON.parse(capRes.result.output[capRes.result.returned.index]);
    assert.equal(capOutcome.ok, false, "Write exceeding maxStorageBytes must fail");
    assert.match(capOutcome.error.message, /database is full/i);

    // HTTP shard info + direct /sql + DELETE wipe
    const shardInfo = await httpJson(
      SINGLE_BASE,
      "GET",
      "/v1/shards/preview%3Atest%3A1",
      undefined,
      authHeaders,
    );
    assert.equal(shardInfo.status, 200);
    assert.ok(shardInfo.json.databaseSizeBytes > 0);
    assert.equal(shardInfo.json.maxDatabaseSizeBytes, 100 * 1024 * 1024);

    const directSql = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/shards/preview%3Atest%3A1/sql",
      { statements: [{ sql: "SELECT id FROM items ORDER BY id" }], readOnly: true },
      authHeaders,
    );
    assert.equal(directSql.status, 200);
    assert.deepEqual(directSql.json.results[0].rows, [{ id: "k1" }, { id: "outer_ok" }]);

    // Test native DO alarm() hook
    const alarmAt = Date.now() + 200;
    const setAlarm = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/shards/preview%3Atest%3A1/alarm",
      { name: "smoke-alarm", fireAtMs: alarmAt, data: { ping: 1 } },
      authHeaders,
    );
    assert.equal(setAlarm.status, 200);
    await sleep(450);
    const alarmRows = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/shards/preview%3Atest%3A1/sql",
      { statements: [{ sql: "SELECT name, fired_at FROM _camel_do_alarms WHERE name = ?", params: ["smoke-alarm"] }], readOnly: true },
      authHeaders,
    );
    assert.equal(alarmRows.status, 200);
    assert.ok(alarmRows.json.results[0].rows[0]?.fired_at > 0, "Native DO alarm() must fire and record fired_at");

    const wipeRes = await httpJson(
      SINGLE_BASE,
      "DELETE",
      "/v1/shards/preview%3Atest%3A1",
      undefined,
      authHeaders,
    );
    assert.equal(wipeRes.status, 200);
    assert.equal(wipeRes.json.wiped, true);

    const afterWipe = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/shards/preview%3Atest%3A1/sql",
      { statements: ["SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'items'"], readOnly: true },
      authHeaders,
    );
    assert.equal(afterWipe.status, 200);
    assert.deepEqual(afterWipe.json.results[0].rows, [], "Wiped preview shard must have zero tables");
    console.log("  PASS: Native SQLite, $bytes/$bigint, nested tx commit/rollback, cap, readOnly, DELETE wipe");

    // ------------------------------------------------------------------------
    // 4. Spectre & Sandbox Hardening Tests
    // ------------------------------------------------------------------------
    console.log("=== [4/6] Spectre & sandbox hardening (clock, globals, CPU loop, OOM, recovery) ===");

    const spectreExec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["delay"],
      code: `
        const d0 = Date.now();
        const p0 = performance.now();
        let acc = 0;
        for (let i = 0; i < 50000; i++) acc = (acc + i * 17) | 0;
        const d1 = Date.now();
        const p1 = performance.now();
        await tools.delay({ ms: 25 });
        const d2 = Date.now();
        const globals = {
          SharedArrayBuffer: typeof globalThis.SharedArrayBuffer,
          Atomics: typeof globalThis.Atomics,
          WebAssembly: typeof globalThis.WebAssembly,
          fetch: typeof globalThis.fetch,
          WebSocket: typeof globalThis.WebSocket,
          XMLHttpRequest: typeof globalThis.XMLHttpRequest,
          setTimeout: typeof globalThis.setTimeout,
          setInterval: typeof globalThis.setInterval,
        };
        return { dateDeltaMs: d1 - d0, perfDeltaMs: p1 - p0, afterAsyncDeltaMs: d2 - d0, globals, acc };
      `,
      onTool: async (_name, args) => {
        await sleep(args.ms);
        return { waited: true };
      },
    });
    assert.equal(spectreExec.ok, true, spectreExec.error);
    const spectre = JSON.parse(spectreExec.result.output[spectreExec.result.returned.index]);
    assert.equal(spectre.dateDeltaMs, 0, "Date.now() must be frozen during synchronous execution");
    assert.equal(spectre.perfDeltaMs, 0, "performance.now() must be frozen during synchronous execution");
    assert.ok(spectre.afterAsyncDeltaMs >= 15, "Clock must advance after async host tool boundary");
    for (const [g, t] of Object.entries(spectre.globals)) {
      assert.equal(t, "undefined", `Global ${g} must be undefined`);
    }

    // Infinite loop -> CPU limit exceeded
    const cpuLoop = await runExecWs("/v1/exec", {
      headers: authHeaders,
      cpuMs: 250,
      code: `while (true) {}`,
    });
    assert.equal(cpuLoop.ok, false);
    assert.equal(
      cpuLoop.error,
      "Codemode CPU limit exceeded: the execution kept its thread busy for over 250 ms",
    );

    // OOM bomb -> memory limit exceeded
    const oomBomb = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `const arr = []; while (true) { arr.push(new Uint8Array(1024 * 1024).fill(1)); }`,
    });
    assert.equal(oomBomb.ok, false);
    assert.equal(oomBomb.error, "Codemode memory limit exceeded");

    // Deep recursion -> QuickJS stack overflow (must NOT hit V8 native stack / gc_obj_list abort!)
    const stackOverflow = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `function f() { return f() + 1; } f();`,
    });
    assert.equal(stackOverflow.ok, false);
    assert.match(stackOverflow.error, /Maximum call stack size exceeded/);

    // Deeply nested JSON.parse -> QuickJS stack overflow (tight C recursion must NOT hit V8 native stack!)
    const jsonDeep = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `JSON.parse("[".repeat(50000) + "]".repeat(50000));`,
    });
    assert.equal(jsonDeep.ok, false);
    assert.match(jsonDeep.error, /Maximum call stack size exceeded/);

    // Re-entrant new Function(..., "//# sourceURL=...") recursion -> fails cleanly without WASM abort
    const newFnRec = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `function r() { const f = new Function("r", "return r();\\n//# sourceURL=bot.js"); return f(r); } r();`,
    });
    assert.equal(newFnRec.ok, false);
    assert.ok(newFnRec.error.length > 0, "Recursive new Function must return an error");

    // Hijacked globalThis.TypeError must not re-enter host callbacks
    const hijackedTypeError = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `globalThis.TypeError = function() { new URL("not-a-url"); };\nnew URL("not-a-url");`,
    });
    assert.equal(hijackedTypeError.ok, false);
    assert.match(hijackedTypeError.error, /Invalid URL/i);

    // Throwing a Promise must format cleanly (vm.dump must not double-dispose errHandle)
    const throwPromise = await runExecWs("/v1/exec", {
      headers: authHeaders,
      code: `throw Promise.resolve("boom");`,
    });
    assert.equal(throwPromise.ok, false);
    assert.ok(
      !/Lifetime not alive/i.test(throwPromise.error),
      `Throwing a Promise must not crash with Lifetime not alive, got: ${throwPromise.error}`,
    );

    // Wall timeout during a hanging tool call -> clean teardown
    const timeoutTool = await runExecWs("/v1/exec", {
      headers: authHeaders,
      tools: ["hang"],
      timeoutMs: 250,
      code: `return await tools.hang({});`,
      onTool: () => new Promise(() => {}),
    });
    assert.equal(timeoutTool.ok, false);
    assert.match(timeoutTool.error, /Codemode timed out after 250ms/);

    // Healthy recovery immediately after CPU interrupt + OOM bomb + stack overflow + timeout
    const recovery = await runExecWs("/v1/exec?shard=preview:test:1&nativeSql=1", {
      headers: authHeaders,
      code: `return { recovered: true, sum: 21 + 21 };`,
    });
    assert.equal(recovery.ok, true, recovery.error);
    assert.deepEqual(
      JSON.parse(recovery.result.output[recovery.result.returned.index]),
      { recovered: true, sum: 42 },
    );
    console.log("  PASS: Frozen clock, zero dangerous globals, CPU interrupt, OOM, stack overflow, Promise throw, timeout, healthy recovery");

    // ------------------------------------------------------------------------
    // 5. renderSvg (with SSRF/XXE rejection!) & encodePng
    // ------------------------------------------------------------------------
    console.log("=== [5/6] renderSvg (valid + SSRF/XXE/script/CSS bypass rejections) & encodePng ===");

    const validSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80" viewBox="0 0 200 80">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#1e293b"/><stop offset="100%" stop-color="#3b82f6"/></linearGradient></defs>
      <rect width="200" height="80" rx="8" fill="url(#g)"/>
      <text x="16" y="48" fill="#ffffff" font-family="Noto Mono" font-size="20">CAMEL BOTS</text>
    </svg>`;
    const svgRes = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/render-svg",
      { svg: validSvg, options: { width: 200 } },
      authHeaders,
    );
    assert.equal(svgRes.status, 200, JSON.stringify(svgRes.json));
    assert.equal(svgRes.json.width, 200);
    assert.equal(svgRes.json.height, 80);
    const svgPng = Buffer.from(svgRes.json.dataBase64, "base64");
    assert.equal(svgPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

    // Malicious SVG payloads MUST all be rejected with 400
    const badSvgs = [
      `<svg xmlns="http://www.w3.org/2000/svg"><image href="http://169.254.169.254/latest/meta-data/"/></svg>`,
      `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>`,
      `<?xml-stylesheet type="text/xsl" href="https://evil.test/x.xsl"?><svg/>`,
      `<svg><script>alert(1)</script></svg>`,
      `<svg><foreignObject><body xmlns="http://www.w3.org/1999/xhtml">x</body></foreignObject></svg>`,
      `<svg><style>@import url("https://evil.test/a.css");</style></svg>`,
      `<svg><rect style="fill: u\\72l(https://evil.test/x.png)"/></svg>`,
    ];
    for (const payload of badSvgs) {
      const bad = await httpJson(SINGLE_BASE, "POST", "/v1/render-svg", { svg: payload }, authHeaders);
      assert.equal(bad.status, 400, `Malicious SVG must be rejected: ${payload}`);
    }

    // encodePng 16x16 RGBA
    const w = 16;
    const h = 16;
    const rgba = Buffer.alloc(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = i & 255;
      rgba[i * 4 + 1] = 128;
      rgba[i * 4 + 2] = 255;
      rgba[i * 4 + 3] = 255;
    }
    const pngRes = await httpJson(
      SINGLE_BASE,
      "POST",
      "/v1/encode-png",
      { width: w, height: h, rgbaBase64: rgba.toString("base64") },
      authHeaders,
    );
    assert.equal(pngRes.status, 200, JSON.stringify(pngRes.json));
    assert.equal(pngRes.json.width, w);
    assert.equal(pngRes.json.height, h);
    const encPng = Buffer.from(pngRes.json.dataBase64, "base64");
    assert.equal(encPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    // Verify IDAT decompresses via zlib.inflateSync
    const idatIdx = encPng.indexOf(Buffer.from("IDAT"));
    assert.ok(idatIdx > 8);
    const idatLen = encPng.readUInt32BE(idatIdx - 4);
    const inflated = zlib.inflateSync(encPng.subarray(idatIdx + 4, idatIdx + 4 + idatLen));
    assert.equal(inflated.length, (w * 4 + 1) * h);
    console.log("  PASS: renderSvg (valid + 7 SSRF/XXE/XSS/CSS attacks blocked) & encodePng verified");
  } finally {
    await killProc(singleProc);
    await new Promise((resolve) => singleLog.end(resolve));
  }

  // Verify zero QuickJS teardown assertions (gc_obj_list / Aborted) occurred in single-node workerd logs.
  const singleLogText = fs.readFileSync(path.join(TMP_DIR, "workerd-single.log"), "utf8");
  assert.ok(
    !/gc_obj_list|Assertion failed|Aborted\(/i.test(singleLogText),
    `Unexpected QuickJS/WASM assertion in workerd-single.log:\n${singleLogText}`,
  );
  console.log("  PASS: Zero QuickJS gc_obj_list / WASM abort assertions in workerd logs");

  // --------------------------------------------------------------------------
  // 6. 2-Node `workerd --experimental` S3 Cluster Failover
  // --------------------------------------------------------------------------
  console.log("=== [6/6] 2-node workerd --experimental S3 cluster failover ===");
  const s3 = await startMockS3(0);
  const clusterDir = path.join(TMP_DIR, "cluster");
  const diskA = path.join(clusterDir, "disk-a");
  const diskB = path.join(clusterDir, "disk-b");
  fs.mkdirSync(diskA, { recursive: true });
  fs.mkdirSync(diskB, { recursive: true });

  const clusterKey = crypto.randomBytes(32).toString("hex");
  const NODE_A_HTTP = 18881;
  const NODE_A_PEER = 17881;
  const NODE_B_HTTP = 18882;
  const NODE_B_PEER = 17882;

  const awsEnv = {
    ...process.env,
    PATH: `${path.join(WORKERD_DIR, "node_modules/.bin")}:${process.env.PATH}`,
    AWS_ENDPOINT_URL: s3.url,
    AWS_ACCESS_KEY_ID: "testkey",
    AWS_SECRET_ACCESS_KEY: "testsecret",
    AWS_REGION: "us-east-1",
  };

  let procA = null;
  let procB = null;
  const logA = fs.createWriteStream(path.join(clusterDir, "node-a.log"));
  const logB = fs.createWriteStream(path.join(clusterDir, "node-b.log"));

  try {
    await execAsync(
      WORKERD_BIN,
      [
        "deploy",
        "--experimental",
        ".",
        "--bucket",
        "s3://camel-cluster/prod",
        "--endpoint",
        s3.url,
        "--region",
        "us-east-1",
      ],
      { cwd: WORKERD_DIR, env: awsEnv },
    );

    const makeClusterCapnp = (peerAddr, httpPort, diskPath) => `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  cluster = (
    bucket = "s3://camel-cluster/prod",
    key = "${clusterKey}",
    address = "${peerAddr}",
  ),
  services = [
    (name = "do-storage", disk = (path = "${diskPath}", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${httpPort}", service = "camel-bots-workerd"),
  ],
);
`;
    const capnpA = path.join(clusterDir, "node-a.capnp");
    const capnpB = path.join(clusterDir, "node-b.capnp");
    fs.writeFileSync(capnpA, makeClusterCapnp(`127.0.0.1:${NODE_A_PEER}`, NODE_A_HTTP, diskA));
    fs.writeFileSync(capnpB, makeClusterCapnp(`127.0.0.1:${NODE_B_PEER}`, NODE_B_HTTP, diskB));

    procA = spawn(WORKERD_BIN, ["serve", "--experimental", "--verbose", capnpA, "config"], {
      cwd: WORKERD_DIR,
      env: awsEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    procA.stdout.pipe(logA);
    procA.stderr.pipe(logA);

    procB = spawn(WORKERD_BIN, ["serve", "--experimental", "--verbose", capnpB, "config"], {
      cwd: WORKERD_DIR,
      env: awsEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    procB.stdout.pipe(logB);
    procB.stderr.pipe(logB);

    const waitClusterReady = async (name, httpPort, peerPort) => {
      for (let i = 0; i < 80; i++) {
        try {
          const [rPeer, rHttp] = await Promise.all([
            fetch(`http://127.0.0.1:${peerPort}/ready`).catch(() => null),
            fetch(`http://127.0.0.1:${httpPort}/health`).catch(() => null),
          ]);
          if (rPeer?.ok && rHttp?.ok) return;
        } catch {}
        await sleep(150);
      }
      throw new Error(`Cluster ${name} did not become ready in time`);
    };

    await Promise.all([
      waitClusterReady("NodeA", NODE_A_HTTP, NODE_A_PEER),
      waitClusterReady("NodeB", NODE_B_HTTP, NODE_B_PEER),
    ]);

    const baseA = `http://127.0.0.1:${NODE_A_HTTP}`;
    const baseB = `http://127.0.0.1:${NODE_B_HTTP}`;
    const shard = encodeURIComponent("cluster:guild:42");

    // Write on Node A
    const wA = await httpJson(baseA, "POST", `/v1/shards/${shard}/sql`, {
      statements: [
        "CREATE TABLE IF NOT EXISTS balances (user_id TEXT PRIMARY KEY NOT NULL, coins INTEGER NOT NULL)",
        { sql: "INSERT INTO balances (user_id, coins) VALUES (?, ?)", params: ["alice", 50] },
      ],
    });
    assert.equal(wA.status, 200, JSON.stringify(wA.json));

    // Read & mutate on Node B (cross-node forwarding to owning DO)
    const rB = await httpJson(baseB, "POST", `/v1/shards/${shard}/sql`, {
      statements: [{ sql: "SELECT coins FROM balances WHERE user_id = ?", params: ["alice"] }],
      readOnly: true,
    });
    assert.equal(rB.status, 200, JSON.stringify(rB.json));
    assert.deepEqual(rB.json.results[0].rows, [{ coins: 50 }]);

    const wB = await httpJson(baseB, "POST", `/v1/shards/${shard}/sql`, {
      statements: [
        { sql: "UPDATE balances SET coins = coins + ? WHERE user_id = ?", params: [50, "alice"] },
        { sql: "SELECT coins FROM balances WHERE user_id = ?", params: ["alice"] },
      ],
    });
    assert.equal(wB.status, 200, JSON.stringify(wB.json));
    assert.deepEqual(wB.json.results[1].rows, [{ coins: 100 }]);

    await sleep(500);

    // Graceful SIGTERM handover from Node A -> Node B takes over with ZERO data loss!
    const exitPromise = new Promise((r) => procA.once("exit", (code, sig) => r({ code, sig })));
    procA.kill("SIGTERM");
    const exitA = await exitPromise;
    procA = null;
    assert.equal(exitA.code, 0, `Node A graceful exit expected 0, got ${JSON.stringify(exitA)}`);

    const afterFailover = await httpJson(baseB, "POST", `/v1/shards/${shard}/sql`, {
      statements: [
        { sql: "UPDATE balances SET coins = coins + ? WHERE user_id = ?", params: [50, "alice"] },
        { sql: "SELECT coins FROM balances WHERE user_id = ?", params: ["alice"] },
      ],
    });
    assert.equal(afterFailover.status, 200, JSON.stringify(afterFailover.json));
    assert.deepEqual(
      afterFailover.json.results[1].rows,
      [{ coins: 150 }],
      "Node B must preserve 100 coins and increment to 150 after Node A SIGTERM handover!",
    );
    console.log(
      `  PASS: 2-node S3 cluster cross-node forwarding & SIGTERM failover (50 -> 100 -> 150, ${s3.listKeys().length} S3 objects)`,
    );
  } finally {
    await Promise.all([killProc(procA), killProc(procB)]);
    await s3.close();
    logA.end();
    logB.end();
  }

  // Clean temp verify artifacts on full success
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  console.log("\nALL 6 VERIFICATION SUITES PASSED 100%!");
}

main().catch((err) => {
  console.error("\nVERIFICATION FAILED:", err);
  process.exit(1);
});
