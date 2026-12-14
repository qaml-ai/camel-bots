import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { WebSocketServer, type WebSocket } from "ws";
import { executeCode, type ToolBridge } from "../src/runtime/codemode.ts";
import type { WireMessage } from "../src/runtime/rpc.ts";
import {
  WorkerdClient,
  WorkerdExec,
  WorkerdHttpError,
  execWebSocketUrl,
  safeWorkerdUrl,
  workerdSettings,
} from "../src/runtime/workerd-exec.ts";
import {
  LocalWorkerdExec,
  workerdAvailable,
  workerdBinary,
} from "../src/runtime/workerd-local.ts";

interface MockWsServer {
  url: string;
  wss: WebSocketServer;
  server: Server;
  close(): Promise<void>;
}

async function startMockWsServer(
  onConnection: (ws: WebSocket, req: IncomingMessage) => void,
  options: { rejectUpgradeStatus?: number } = {},
): Promise<MockWsServer> {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (options.rejectUpgradeStatus) {
      socket.write(`HTTP/1.1 ${options.rejectUpgradeStatus} Unauthorized\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit("connection", ws, req);
    });
  });
  wss.on("connection", onConnection);

  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    wss,
    server,
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe("WorkerdExec", () => {
  it("completes a full executeCode round-trip with tool calls, output events, and Bearer auth", async () => {
    let seenAuth: string | undefined;
    let seenPath: string | undefined;
    let seenExecuteParams: Record<string, unknown> | undefined;

    const mock = await startMockWsServer((ws, req) => {
      seenAuth = req.headers.authorization;
      seenPath = req.url;

      let executeId: string | undefined;
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          executeId = msg.id;
          seenExecuteParams = msg.params;
          // Emit an output event, then call a host tool.
          ws.send(JSON.stringify({ type: "event", event: { type: "output", text: "booting\n" } }));
          ws.send(JSON.stringify({
            type: "request",
            id: "tool-1",
            method: "tool",
            params: { name: "add", args: { a: 2, b: 40 } },
          }));
        } else if (msg.type === "response" && msg.id === "tool-1") {
          const sum = JSON.parse(msg.result as string) as { sum: number };
          ws.send(JSON.stringify({ type: "event", event: { type: "output", text: `sum=${sum.sum}\n` } }));
          ws.send(JSON.stringify({
            type: "response",
            id: executeId!,
            result: {
              output: ["booting\n", `sum=${sum.sum}\n`, JSON.stringify({ answer: sum.sum })],
              truncated: false,
              returned: { index: 2, json: true, truncated: false },
              cpuMs: 7,
            },
          }));
        }
      });
    });

    const pool = new WorkerdExec({ url: mock.url, authToken: "top-secret-token" });
    try {
      const streamed: string[] = [];
      const bridge: ToolBridge = {
        names: ["add"],
        async call(name, args) {
          assert.equal(name, "add");
          return { sum: Number(args.a) + Number(args.b) };
        },
      };

      const result = await executeCode({
        code: "return await tools.add({ a: 2, b: 40 });",
        bridge,
        pool,
        timeoutMs: 5_000,
        cpuMs: 1_000,
        maxOutputCharacters: 4_096,
        onEvent: event => streamed.push(event.text),
      });

      assert.equal(seenAuth, "Bearer top-secret-token");
      assert.equal(seenPath, "/v1/exec");
      assert.equal(seenExecuteParams?.code, "return await tools.add({ a: 2, b: 40 });");
      assert.deepEqual(seenExecuteParams?.tools, ["add"]);
      assert.equal(seenExecuteParams?.cpuMs, 1_000);
      assert.equal(seenExecuteParams?.maxOutputCharacters, 4_096);
      assert.deepEqual(streamed, ["booting\n", "sum=42\n"]);
      assert.deepEqual(result, {
        output: ["booting\n", "sum=42\n", "{\"answer\":42}"],
        truncated: false,
        returned: { index: 2, json: true, truncated: false },
        cpuMs: 7,
      });
      assert.equal(pool.running, 0);
      assert.equal(pool.queued, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("propagates execution errors returned by workerd", async () => {
    const mock = await startMockWsServer(ws => {
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          ws.send(JSON.stringify({ type: "response", id: msg.id, error: "ReferenceError: boom is not defined" }));
        }
      });
    });

    const pool = new WorkerdExec({ url: mock.url });
    try {
      await assert.rejects(
        executeCode({
          code: "boom();",
          bridge: { names: [], call: async () => null },
          pool,
          timeoutMs: 5_000,
        }),
        /ReferenceError: boom is not defined/,
      );
      assert.equal(pool.running, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("attributes pending tool call when guest timeout arrives before host timer", async () => {
    let seenTimeoutMs: unknown;
    const mock = await startMockWsServer(ws => {
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          seenTimeoutMs = msg.params.timeoutMs;
          ws.send(JSON.stringify({
            type: "request",
            id: "tool-1",
            method: "tool",
            params: { name: "ai", args: {} },
          }));
          setTimeout(() => {
            ws.send(JSON.stringify({
              type: "response",
              id: msg.id,
              error: "Codemode timed out after 500ms",
            }));
          }, 15);
        }
      });
    });

    const pool = new WorkerdExec({ url: mock.url });
    try {
      await assert.rejects(
        executeCode({
          code: "await tools.ai({});",
          bridge: {
            names: ["ai"],
            call: (_name, _args, signal) => new Promise((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            }),
          },
          pool,
          timeoutMs: 5_000,
        }),
        /Codemode timed out after \d+ms while ai was still running/,
      );
      assert.equal(seenTimeoutMs, 5_250);
      assert.equal(pool.running, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("reports HTTP 401 upgrade rejection cleanly without leaking slots", async () => {
    const mock = await startMockWsServer(() => {}, { rejectUpgradeStatus: 401 });
    const pool = new WorkerdExec({ url: mock.url, authToken: "wrong-token" });
    try {
      await assert.rejects(
        executeCode({
          code: "1 + 1",
          bridge: { names: [], call: async () => null },
          pool,
          timeoutMs: 5_000,
        }),
        /HTTP 401/,
      );
      assert.equal(pool.running, 0);
      assert.equal(pool.queued, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("retries transient 502/503 WebSocket upgrade rejections before opening without leaking slots", async () => {
    let upgradeAttempts = 0;
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      upgradeAttempts++;
      if (upgradeAttempts === 1) {
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (upgradeAttempts === 2) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on("message", raw => {
          const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
          if (msg.type === "request" && msg.method === "execute") {
            ws.send(JSON.stringify({
              type: "response",
              id: msg.id,
              result: { output: ["recovered"], truncated: false, cpuMs: 1 },
            }));
          }
        });
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const pool = new WorkerdExec({
      url: `http://127.0.0.1:${port}`,
      max: 1,
      maxConnectAttempts: 4,
      connectRetryBaseMs: 15,
    });
    try {
      const result = await executeCode({
        code: "return 'recovered';",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 5_000,
      });
      assert.equal(upgradeAttempts, 3);
      assert.deepEqual(result.output, ["recovered"]);
      assert.equal(pool.running, 0);
      assert.equal(pool.queued, 0);
    } finally {
      pool.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("retries pre-open socket hang ups and cancels pending retry cleanly on end()", async () => {
    let attempts = 0;
    const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (req, socket, head) => {
      attempts++;
      if (attempts === 1) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on("message", raw => {
          const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
          if (msg.type === "request" && msg.method === "execute") {
            ws.send(JSON.stringify({
              type: "response",
              id: msg.id,
              result: { output: ["after-reset"], truncated: false },
            }));
          }
        });
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const pool = new WorkerdExec({
      url: `http://127.0.0.1:${port}`,
      max: 1,
      maxConnectAttempts: 3,
      connectRetryBaseMs: 15,
    });
    try {
      const result = await executeCode({
        code: "1",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 5_000,
      });
      assert.equal(attempts, 2);
      assert.deepEqual(result.output, ["after-reset"]);
      assert.equal(pool.running, 0);
    } finally {
      pool.close();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>(resolve => wss.close(() => resolve()));
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // Cancelling a guest during retry backoff must release the slot immediately without leaking.
    const always503 = await startMockWsServer(() => {}, { rejectUpgradeStatus: 503 });
    const slowRetryPool = new WorkerdExec({
      url: always503.url,
      max: 1,
      maxConnectAttempts: 4,
      connectRetryBaseMs: 5_000,
    });
    try {
      const g = slowRetryPool.open();
      assert.equal(slowRetryPool.running, 1);
      await new Promise(r => setTimeout(r, 40));
      g.end();
      assert.equal(slowRetryPool.running, 0);
      assert.equal(slowRetryPool.queued, 0);
    } finally {
      slowRetryPool.close();
      await always503.close();
    }
  });

  it("retries post-open 1006 close before any guest RPC/output, but NEVER retries after a host tool RPC", async () => {
    // 1. Abrupt 1006 close before any guest message (e.g. workerd DO reset / WAL capture-lost abort) retries cleanly.
    let preRpcAttempts = 0;
    const preRpcMock = await startMockWsServer(ws => {
      preRpcAttempts++;
      const attempt = preRpcAttempts;
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          if (attempt === 1) {
            // Simulate abrupt 1006 drop with zero guest responses/RPCs sent.
            ws.terminate();
            return;
          }
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: { output: ["retried-after-1006"], truncated: false, cpuMs: 2 },
          }));
        }
      });
    });

    const retryPool = new WorkerdExec({
      url: preRpcMock.url,
      max: 1,
      connectRetryBaseMs: 15,
      maxAbruptCloseRetries: 2,
    });
    try {
      const res = await executeCode({
        code: "return 'ok';",
        bridge: { names: [], call: async () => null },
        pool: retryPool.scoped({ shard: "bot:wal-reset" }),
        timeoutMs: 5_000,
      });
      assert.equal(preRpcAttempts, 2);
      assert.deepEqual(res.output, ["retried-after-1006"]);
      assert.equal(retryPool.running, 0);
      assert.equal(retryPool.queued, 0);
    } finally {
      retryPool.close();
      await preRpcMock.close();
    }

    // 2. Abrupt 1006 close AFTER a host tool RPC must NOT retry (prevents duplicate side effects like Discord sends).
    let postRpcAttempts = 0;
    let toolCalls = 0;
    const postRpcMock = await startMockWsServer(ws => {
      postRpcAttempts++;
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          ws.send(JSON.stringify({
            type: "request",
            id: "tool-side-effect",
            method: "tool",
            params: { name: "send", args: { text: "once" } },
          }));
        } else if (msg.type === "response" && msg.id === "tool-side-effect") {
          // Drop abruptly after side-effecting tool succeeded.
          ws.terminate();
        }
      });
    });

    const noDupPool = new WorkerdExec({
      url: postRpcMock.url,
      max: 1,
      connectRetryBaseMs: 15,
      maxAbruptCloseRetries: 2,
    });
    try {
      await assert.rejects(
        executeCode({
          code: "await tools.send({ text: 'once' });",
          bridge: {
            names: ["send"],
            async call() {
              toolCalls++;
              return { id: "m1" };
            },
          },
          pool: noDupPool.scoped({ shard: "bot:side-effect" }),
          timeoutMs: 5_000,
        }),
        /Workerd sandbox connection closed \(1006\)/,
      );
      assert.equal(postRpcAttempts, 1, "must not retry after a host tool RPC ran");
      assert.equal(toolCalls, 1, "side-effecting host tool must run at most once");
      assert.equal(noDupPool.running, 0);
    } finally {
      noDupPool.close();
      await postRpcMock.close();
    }
  });

  it("enforces max concurrency, preserves dispatched=false while queued, and cancels WS on end()", async () => {
    const activeSockets: WebSocket[] = [];
    let firstSocketClosed!: () => void;
    const firstSocketClosedPromise = new Promise<void>(resolve => { firstSocketClosed = resolve; });

    const mock = await startMockWsServer(ws => {
      const idx = activeSockets.push(ws) - 1;
      if (idx === 0) {
        ws.on("close", () => firstSocketClosed());
      }
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute" && idx > 0) {
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: { output: [`ran-${idx}`], truncated: false, cpuMs: 1 },
          }));
        }
      });
    });

    const pool = new WorkerdExec({ url: mock.url, max: 1 });
    try {
      // Guest 1 occupies the single slot and never responds until cancelled.
      const g1 = pool.open();
      assert.equal(g1.dispatched, true);
      assert.equal(pool.running, 1);
      assert.equal(pool.queued, 0);

      // Guest 2 queues behind Guest 1 with dispatched = false.
      const g2 = pool.open();
      assert.equal(g2.dispatched, false);
      assert.equal(pool.running, 1);
      assert.equal(pool.queued, 1);

      // Wait until Guest 1's WS connects to the mock server.
      while (activeSockets.length < 1) await new Promise(r => setTimeout(r, 10));

      // A third execution via executeCode times out while waiting in queue and reports the queue timeout message.
      await assert.rejects(
        executeCode({
          code: "queued()",
          bridge: { names: [], call: async () => null },
          pool,
          timeoutMs: 60,
        }),
        /waiting for a sandbox worker/,
      );
      assert.equal(pool.queued, 1);

      // Cancelling Guest 1 closes the server WS and immediately admits Guest 2.
      g1.end();
      await firstSocketClosedPromise;
      assert.equal(g2.dispatched, true);
      assert.equal(pool.running, 1);
      assert.equal(pool.queued, 0);

      // Ending Guest 2 frees the slot for another executeCode call.
      g2.end();
      assert.equal(pool.running, 0);

      const res = await executeCode({
        code: "second()",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 5_000,
      });
      assert.deepEqual(res.output, ["ran-2"]);
      assert.equal(pool.running, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("constructs scoped query parameters and shares the parent concurrency pool", async () => {
    const seenUrls: string[] = [];
    const mock = await startMockWsServer((ws, req) => {
      seenUrls.push(req.url ?? "");
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: { output: ["ok"], truncated: false },
          }));
        }
      });
    });

    assert.equal(
      execWebSocketUrl("https://exec.internal:8443/base/", { shard: "bot:abc", nativeSql: true, readOnly: true }),
      "wss://exec.internal:8443/base/v1/exec?shard=bot%3Aabc&nativeSql=1&readOnly=1",
    );

    const parent = new WorkerdExec({ url: mock.url, max: 1 });
    const scoped = parent.scoped({ shard: "bot:123", nativeSql: true, readOnly: true });
    try {
      // Hold parent slot, verify scoped guest queues on the same pool.
      const held = parent.open();
      assert.equal(held.dispatched, true);
      assert.equal(parent.running, 1);

      const pendingScoped = executeCode({
        code: "scoped()",
        bridge: { names: [], call: async () => null },
        pool: scoped,
        timeoutMs: 5_000,
      });
      assert.equal(parent.queued, 1);

      held.end();
      const result = await pendingScoped;
      assert.deepEqual(result.output, ["ok"]);
      assert.equal(seenUrls.at(-1), "/v1/exec?shard=bot%3A123&nativeSql=1&readOnly=1");
      assert.equal(parent.running, 0);
      assert.equal(parent.queued, 0);
    } finally {
      parent.close();
      await mock.close();
    }
  });

  it("aborts both active and queued executions cleanly on close()", async () => {
    const mock = await startMockWsServer(() => {
      // Intentionally never answers.
    });
    const pool = new WorkerdExec({ url: mock.url, max: 1 });
    try {
      const active = executeCode({
        code: "hang1()",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 10_000,
      });
      const queued = executeCode({
        code: "hang2()",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 10_000,
      });

      assert.equal(pool.running, 1);
      assert.equal(pool.queued, 1);

      pool.close();

      await assert.rejects(active, /Workerd executor closed/);
      await assert.rejects(queued, /Workerd executor closed/);
      assert.equal(pool.running, 0);
      assert.equal(pool.queued, 0);
    } finally {
      await mock.close();
    }
  });

  it("emits concise structured JSON logs on completion and transport errors without leaking secrets", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(" ")); };
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

    const okMock = await startMockWsServer(ws => {
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: { output: ["ok"], truncated: false },
          }));
          ws.close(1000);
        }
      });
    });
    const errMock = await startMockWsServer(() => {}, { rejectUpgradeStatus: 401 });

    const okPool = new WorkerdExec({ url: okMock.url, authToken: "super-secret-token-xyz" });
    const errPool = new WorkerdExec({ url: errMock.url, authToken: "super-secret-token-xyz" });
    try {
      await executeCode({
        code: "return 'secret-user-code-payload';",
        bridge: { names: [], call: async () => null },
        pool: okPool.scoped({ shard: "bot:canary-1" }),
        timeoutMs: 5_000,
      });

      await assert.rejects(
        executeCode({
          code: "return 1;",
          bridge: { names: [], call: async () => null },
          pool: errPool,
          timeoutMs: 5_000,
        }),
        /HTTP 401/,
      );

      // Local pool.close() should not emit workerd_exec_error.
      okPool.close();
      errPool.close();

      const doneEvents = logs
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(ev => ev?.type === "workerd_exec_done");
      const errorEvents = errors
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(ev => ev?.type === "workerd_exec_error");

      assert.equal(doneEvents.length, 1);
      assert.equal(doneEvents[0].shard, "bot:canary-1");
      assert.equal(typeof doneEvents[0].ms, "number");
      assert.equal(typeof doneEvents[0].connectMs, "number");

      assert.equal(errorEvents.length, 1);
      assert.equal(errorEvents[0].shard, null);
      assert.equal(typeof errorEvents[0].ms, "number");
      assert.match(errorEvents[0].error, /HTTP 401/);

      const allText = [...logs, ...errors].join("\n");
      assert.ok(!allText.includes("super-secret-token-xyz"), "authToken must never appear in logs");
      assert.ok(!allText.includes("secret-user-code-payload"), "bot code must never appear in logs");
    } finally {
      console.log = origLog;
      console.error = origError;
      okPool.close();
      errPool.close();
      await okMock.close();
      await errMock.close();
    }
  });
});

describe("workerdSettings", () => {
  it("defaults cleanly when WORKERD_URL is unset", () => {
    const empty = workerdSettings({});
    assert.equal(empty.url, undefined);
    assert.equal(empty.authToken, undefined);
    assert.equal(empty.max, 128);

    const noUrl = workerdSettings({ WORKERD_AUTH_TOKEN: "secret" });
    assert.equal(noUrl.url, undefined);
    assert.equal(noUrl.authToken, undefined);
    assert.equal(noUrl.max, 128);
  });

  it("parses WORKERD_URL, WORKERD_AUTH_TOKEN, and WORKERD_MAX_CONCURRENT", () => {
    const configured = workerdSettings({
      WORKERD_URL: "http://workerd.internal:8787",
      WORKERD_AUTH_TOKEN: "tok-123",
      WORKERD_MAX_CONCURRENT: "64",
    });

    assert.equal(configured.url, "http://workerd.internal:8787");
    assert.equal(configured.authToken, "tok-123");
    assert.equal(configured.max, 64);
  });

  it("validates malformed settings and redacts credentials in safeWorkerdUrl", () => {
    assert.throws(() => workerdSettings({ WORKERD_URL: "ftp://bad" }), /http:|https:|ws:|wss:/);
    assert.throws(() => workerdSettings({ WORKERD_MAX_CONCURRENT: "0" }), /positive integer/);
    assert.equal(safeWorkerdUrl("https://user:secret@workerd.internal:8443/"), "https://workerd.internal:8443");
  });
});

describe("LocalWorkerdExec", () => {
  it("delegates directly to WorkerdExec when url / WORKERD_URL is configured without spawning a subprocess", async () => {
    let seenAuth: string | undefined;
    const mock = await startMockWsServer((ws, req) => {
      seenAuth = req.headers.authorization;
      ws.on("message", raw => {
        const msg = JSON.parse(raw.toString("utf8")) as WireMessage;
        if (msg.type === "request" && msg.method === "execute") {
          ws.send(JSON.stringify({
            type: "response",
            id: msg.id,
            result: { output: ["remote-ok"], truncated: false, cpuMs: 1 },
          }));
        }
      });
    });

    const pool = new LocalWorkerdExec({
      env: { WORKERD_URL: mock.url, WORKERD_AUTH_TOKEN: "remote-tok", WORKERD_MAX_CONCURRENT: "4" },
    });
    try {
      assert.equal(pool.max, 4);
      const res = await executeCode({
        code: "1 + 1",
        bridge: { names: [], call: async () => null },
        pool,
        timeoutMs: 5_000,
      });
      assert.equal(seenAuth, "Bearer remote-tok");
      assert.deepEqual(res.output, ["remote-ok"]);
      assert.equal(pool.running, 0);
      assert.equal(pool.queued, 0);
    } finally {
      pool.close();
      await mock.close();
    }
  });

  it("lazily spawns local workerd, runs code and tools, and tears down cleanly on close()", { skip: !workerdAvailable({ ...process.env, WORKERD_URL: "" }) && !process.env.CI && "workerd is not ready" }, async () => {
    assert.ok(workerdBinary({ ...process.env, WORKERD_URL: "" }), "workerd binary should be discoverable");
    const pool = new LocalWorkerdExec({ env: { ...process.env, WORKERD_URL: "" }, max: 4 });
    try {
      assert.equal(pool.running, 0);
      const result = await executeCode({
        code: "const res = await tools.echo({ n: 21 }); return res.n * 2;",
        bridge: {
          names: ["echo"],
          async call(_name, args) { return args; },
        },
        pool,
        timeoutMs: 15_000,
      });
      assert.equal(result.returned?.json, true);
      assert.equal(result.output[result.returned!.index!], "42");
      assert.equal(pool.running, 0);
    } finally {
      pool.close();
    }
  });
});

describe("WorkerdClient", () => {
  it("shares the migration retry budget across timeouts and resets and never replays previews", async () => {
    let calls = 0;
    const client = new WorkerdClient({
      url: "http://127.0.0.1:8787", retryBaseMs: 0, maxAttempts: 5,
      fetch: async () => {
        if (++calls === 2) return Response.json({ ok: false, error: "Durable Object reset because its code was updated." }, { status: 400 });
        return new Response(null, { status: 504 });
      },
    });
    await assert.rejects(client.shardMigrate("bot", []), (e: unknown) => e instanceof WorkerdHttpError && e.status === 504);
    assert.equal(calls, 3, "only one timeout retry even with a DO reset in between");
    for (const id of ["bot--preview-1", "bot--preview-1--g123", "preview:bot:1"]) {
      const before: number = calls;
      await assert.rejects(client.shardMigrate(id, []), WorkerdHttpError);
      assert.equal(calls, before + 1);
    }
  });

  it("discards a late migration response after the caller cancels", async () => {
    const caller = new AbortController();
    const client = new WorkerdClient({
      url: "http://127.0.0.1:8787",
      fetch: async () => {
        caller.abort(new Error("fenced"));
        return Response.json({ ok: true, applied: 0 });
      },
    });
    await assert.rejects(client.shardMigrate("bot", [], { signal: caller.signal }), /fenced/);
  });

  it("calls health, ready, shardInfo, shardSql, and wipeShard with Bearer auth and handles errors", async () => {
    const requests: Array<{ method: string; url: string; auth?: string; body?: unknown }> = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization, body });

      if (req.url === "/health" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, runtime: "workerd-quickjs" }));
        return;
      }
      if (req.url === "/ready" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ready: true }));
        return;
      }
      if (req.url?.startsWith("/v1/")) {
        if (req.headers.authorization !== "Bearer admin-secret") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "unauthorized" }));
          return;
        }
        if (req.url === "/v1/shards/bot%3A42" && req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            shardId: "bot:42",
            databaseSizeBytes: 8192,
            maxDatabaseSizeBytes: 52428800,
            alarmAt: 1735689600000,
          }));
          return;
        }
        if (req.url === "/v1/shards/bot%3A42/sql" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ results: [{ rows: [{ n: 1 }] }] }));
          return;
        }
        if (req.url === "/v1/shards/preview%3Abot%3A42" && req.method === "DELETE") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, wiped: true }));
          return;
        }
        if (req.url === "/v1/shards/bot%3A42/migrate" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, shardId: "bot:42", applied: 1, total: 1, databaseSizeBytes: 12288 }));
          return;
        }
        if (req.url === "/v1/shards/bot%3A42/export" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, shardId: "bot:42", chunks: [], nextCursor: null, done: true }));
          return;
        }
        if (req.url === "/v1/shards/bot%3A42/import" && req.method === "POST") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, shardId: "bot:42", mode: "reset", tablesCreated: 1 }));
          return;
        }
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const client = new WorkerdClient({ url: baseUrl, authToken: "admin-secret", timeoutMs: 5_000 });
      assert.deepEqual(await client.health(), { ok: true, runtime: "workerd-quickjs" });
      assert.deepEqual(await client.ready(), { ready: true });
      assert.deepEqual(await client.shardInfo("bot:42"), {
        shardId: "bot:42",
        databaseSizeBytes: 8192,
        maxDatabaseSizeBytes: 52428800,
        alarmAt: 1735689600000,
      });
      assert.deepEqual(
        await client.shardSql("bot:42", [{ sql: "SELECT ? AS n", params: [1] }], true),
        { results: [{ rows: [{ n: 1 }] }] },
      );
      assert.deepEqual(await client.wipeShard("preview:bot:42"), { ok: true, wiped: true });
      assert.deepEqual(
        await client.shardMigrate("bot:42", ["CREATE TABLE t (id INTEGER PRIMARY KEY)"]),
        { ok: true, shardId: "bot:42", applied: 1, total: 1, databaseSizeBytes: 12288 },
      );
      assert.deepEqual(
        await client.shardExport("bot:42", { maxRowsPerPage: 500 }),
        { ok: true, shardId: "bot:42", chunks: [], nextCursor: null, done: true },
      );
      assert.deepEqual(
        await client.shardImport("bot:42", { mode: "reset", schema: { tables: [{ name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" }] } }),
        { ok: true, shardId: "bot:42", mode: "reset", tablesCreated: 1 },
      );

      // Verify auth headers & bodies.
      assert.equal(requests[0].auth, undefined);
      assert.equal(requests[1].auth, undefined);
      assert.equal(requests[2].auth, "Bearer admin-secret");
      assert.equal(requests[3].auth, "Bearer admin-secret");
      assert.deepEqual(requests[3].body, {
        statements: [{ sql: "SELECT ? AS n", params: [1] }],
        readOnly: true,
      });
      assert.equal(requests[4].auth, "Bearer admin-secret");
      assert.equal(requests[5].auth, "Bearer admin-secret");
      assert.deepEqual(requests[5].body, { sqls: ["CREATE TABLE t (id INTEGER PRIMARY KEY)"] });
      assert.equal(requests[6].auth, "Bearer admin-secret");
      assert.deepEqual(requests[6].body, { maxRowsPerPage: 500 });
      assert.equal(requests[7].auth, "Bearer admin-secret");
      assert.deepEqual(requests[7].body, {
        mode: "reset",
        schema: { tables: [{ name: "t", sql: "CREATE TABLE t (id INTEGER PRIMARY KEY)" }] },
      });

      // Unauthenticated /v1 call throws WorkerdHttpError(401).
      const unauth = new WorkerdClient({ url: baseUrl });
      await assert.rejects(
        unauth.shardInfo("bot:42"),
        (err: unknown) => err instanceof WorkerdHttpError && err.status === 401,
      );
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("retries up to 5 attempts on transient 502/503 responses and respects AbortSignal during backoff", async () => {
    let calls = 0;
    const client = new WorkerdClient({
      url: "http://127.0.0.1:8787",
      maxAttempts: 5,
      retryBaseMs: 5,
      fetch: async () => {
        calls++;
        if (calls <= 3) {
          return new Response(JSON.stringify({ ok: false, error: "draining" }), { status: calls === 1 ? 502 : 503 });
        }
        return new Response(JSON.stringify({ ok: true, results: [{ rows: [{ n: 7 }] }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const res = await client.shardSql("bot:42", [{ sql: "SELECT 7 AS n" }], true);
    assert.equal(calls, 4);
    assert.deepEqual(res.results?.[0]?.rows, [{ n: 7 }]);

    // Aborting during retry backoff rejects promptly without waiting for remaining attempts.
    const ac = new AbortController();
    let abortCalls = 0;
    const abortClient = new WorkerdClient({
      url: "http://127.0.0.1:8787",
      maxAttempts: 5,
      retryBaseMs: 5_000,
      fetch: async () => {
        abortCalls++;
        setTimeout(() => ac.abort(new Error("caller-aborted")), 20);
        return new Response("503", { status: 503 });
      },
    });
    await assert.rejects(
      abortClient.shardInfo("bot:42", { signal: ac.signal }),
      /caller-aborted/,
    );
    assert.equal(abortCalls, 1);
  });
});
