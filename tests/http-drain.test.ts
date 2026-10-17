// A node's HTTP server and the load balancer (src/app/node.ts; infra/terraform/alb.tf): idle keep-alive sockets outlive
// the ALB's 120 s idle timeout, so the ALB closes them, never the node under a request it just sent; and a drain answers
// the requests under way in full, saying Connection: close, rather than resetting them (each reset an ELB 502).
// Real Postgres and v8-exec; Discord faked at its HTTP boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest, Agent, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { HTTP_KEEP_ALIVE_MS } from "../src/app/node.ts";
import { INTERNAL_SECRET_HEADER } from "../src/app/dispatcher.ts";
import { bundleBot, V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

/** A message handler that waits on the test's hold server, so its event is under way while the node drains. */
const BOT = `
export default {
  async message(event: any, ctx: any) { await ctx.fetch(HOLD + "/" + event.message.id); },
};`;

/** A raw HTTP request on `agent`: its status, headers and body, or the socket error (a reset). */
function send(url: string, agent: Agent, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? "GET", agent, headers: options.headers }, res => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", chunk => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(options.body);
  });
}

test("keep-alive outlives the ALB's idle timeout; a drain answers a request under way in full, with Connection: close", { skip, timeout: 120_000 }, async () => {
  const rest = await new FakeRest().start();
  rest.handler = req => (req.method === "GET" && /\/commands$/.test(req.path) ? { body: [] } : undefined);
  const held = new Map<string, ServerResponse>();
  const hold = createServer((req, res) => { held.set(req.url!.slice(1), res); });
  await new Promise<void>(resolve => hold.listen(0, "127.0.0.1", resolve));
  const holdUrl = `http://127.0.0.1:${(hold.address() as AddressInfo).port}`;
  const { pool } = await testDatabase();
  const v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  const agent = new Agent({ keepAlive: true, maxSockets: 4 });
  after(async () => {
    for (const res of held.values()) res.end("ok");
    await node?.crash().catch(() => {});
    v8.close();
    agent.destroy();
    hold.closeAllConnections();
    await Promise.all([rest.stop(), new Promise(resolve => hold.close(resolve))]);
  });
  node = await createNode({
    node: "node-a", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
    outbound: { allowHttp: true, allow: ["127.0.0.1/32"], timeoutMs: 60_000 },
  });
  const { script, manifest } = await bundleBot({ "bot.ts": BOT.replace("HOLD", JSON.stringify(holdUrl)) }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "slow", name: "slow" });
  await node.directory.bind("slow", GUILD, [CHANNEL]);
  await node.release("slow", (await node.versions.create("slow", script, manifest)).version);

  // Keep-alive: Node says its own idle timeout, past the ALB's 120 s.
  const health = await send(`${node.url}/healthz`, agent);
  assert.equal(health.status, 200);
  assert.ok(HTTP_KEEP_ALIVE_MS > 120_000);
  assert.equal(health.headers["keep-alive"], `timeout=${HTTP_KEEP_ALIVE_MS / 1000}`);

  // An event forwarded to this node, its handler under way when the drain starts.
  const id = snowflake();
  const event = { kind: "message", bot: "slow", guild: GUILD, channel: CHANNEL, user: { id: "300000000000000001", name: "Ana" }, at: Date.now(), message: { id, content: "hi", mentionsBot: true } };
  const forwarded = send(`${node.url}/internal/events`, agent, {
    method: "POST", headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: "test-secret" }, body: JSON.stringify({ event }),
  });
  for (let i = 0; i < 400 && !held.has(id); i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(held.has(id), "the handler is under way");
  const drained = node.drain();
  await new Promise(resolve => setTimeout(resolve, 300));
  held.get(id)!.end("ok");
  const answer = await forwarded;
  assert.equal(answer.status, 200, "answered, not reset");
  assert.equal(JSON.parse(answer.body).ran, true);
  assert.equal(answer.headers.connection, "close", "and the socket closed after it, by the node");
  await drained;
  node = undefined;
});
