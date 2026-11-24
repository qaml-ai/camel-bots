// A node's HTTP server and the load balancer (src/app/node.ts; infra/terraform/alb.tf): idle keep-alive sockets outlive
// the ALB's 120 s idle timeout, so the ALB closes them, never the node under a request it just sent; and a drain answers
// the requests under way in full, saying Connection: close, rather than resetting them (each reset an ELB 502).
// Real Postgres and v8-exec; Discord faked at its HTTP boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest, Agent } from "node:http";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { HTTP_KEEP_ALIVE_MS } from "../src/app/node.ts";
import { INTERNAL_SECRET_HEADER } from "../src/app/dispatcher.ts";
import { bundleBot, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const APP = "500000000000000001";
const GUILD = "100000000000000001";
const CHANNEL = "200000000000000001";

const BOT = `
export const manifest = { commands: [{ name: "ping", description: "Ping" }] };
export default {
  async command(_event: any, ctx: any) { await ctx.reply("pong"); },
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
  let holdRelease!: () => void;
  let releaseHeld = false;
  const held = new Promise<void>(resolve => { holdRelease = resolve; });
  rest.handler = async req => {
    if (req.method === "GET" && /\/guilds\/[^/]+\/commands$/.test(req.path)) {
      releaseHeld = true;
      await held;
      return { body: [] };
    }
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  const agent = new Agent({ keepAlive: true, maxSockets: 4 });
  after(async () => {
    holdRelease();
    await node?.crash().catch(() => {});
    v8.close();
    agent.destroy();
    await rest.stop();
  });
  node = await createNode({
    node: "node-a", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test-secret", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: rest.url, gateway: false },
    camelRun: { url: "http://127.0.0.1:9", apiKey: "k", dailyUsd: 1, configureCredits: false },
  });
  const { script, manifest } = await bundleBot({ "bot.ts": BOT }, "bot.ts", { pool: v8 });
  await node.directory.upsertBot({ id: "slow", name: "slow" });
  await node.directory.bind("slow", GUILD, [CHANNEL]);
  const version = (await node.versions.create("slow", script, manifest)).version;

  // Keep-alive: Node says its own idle timeout, past the ALB's 120 s.
  const health = await send(`${node.url}/healthz`, agent);
  assert.equal(health.status, 200);
  assert.ok(HTTP_KEEP_ALIVE_MS > 120_000);
  assert.equal(health.headers["keep-alive"], `timeout=${HTTP_KEEP_ALIVE_MS / 1000}`);

  // A release request under way when the drain starts.
  const inflight = send(`${node.url}/internal/release`, agent, {
    method: "POST",
    headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: "test-secret" },
    body: JSON.stringify({ bot: "slow", version }),
  });
  for (let i = 0; i < 400 && !releaseHeld; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(releaseHeld, "the release request is under way");
  const drained = node.drain();
  await new Promise(resolve => setTimeout(resolve, 300));
  holdRelease();
  const answer = await inflight;
  assert.equal(answer.status, 200, "answered, not reset");
  assert.equal(JSON.parse(answer.body).ok, true);
  assert.equal(answer.headers.connection, "close", "and the socket closed after it, by the node");
  await drained;
  node = undefined;
});
