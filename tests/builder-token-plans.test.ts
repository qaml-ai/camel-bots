import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode } from "../src/app/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { ed25519, FakeApps, FakeRest } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { testDatabase } from "./storage-helpers.ts";

const owner = "300000000000000001", publicUrl = "https://bots.example";
const discord = await new FakeRest().start(), apps = new FakeApps();
discord.handler = async req => {
  if (req.path === "/oauth2/token") return { body: { access_token: "token-ana", expires_in: 3600 } };
  if (req.headers.authorization === "Bearer token-ana") {
    if (req.path === "/users/@me") return { body: { id: owner, username: "ana", global_name: "Ana", avatar: null } };
    if (req.path === "/users/@me/guilds") return { body: [] };
  }
  return apps.handle(req);
};
const camelRun = await fakeCamelRun();
const db = (await testDatabase()).pool();
const node = await createNode({
  node: "token-plans", database: db, objects: new MemoryObjectStore(), port: 0, internalSecret: "s", tierGates: "on",
  discord: { token: "bot-token", applicationId: "500000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
});
after(async () => {
  try { await node.crash(); }
  finally { await Promise.all([discord.stop(), camelRun.close()]); }
});

const cookie = await signIn(node.url, "ana");
const api = (method: string, path: string, json?: unknown) => fetch(node.url + path, {
  method, headers: { cookie, origin: publicUrl, "x-requested-with": "fetch", "content-type": "application/json" }, body: JSON.stringify(json),
});
const { agentId } = await (await api("POST", "/api/builder/session")).json();
const requestToken = async (args: { bot?: string; app?: string }, key: string) => {
  const path = "/builder/mcp/v2";
  const params = { name: "request_bot_token", arguments: args, _meta: { "agent-runtime/idempotencyKey": key } };
  const request = await camelRun.runtime.request(publicUrl + path, { jsonrpc: "2.0", id: 1, method: "tools/call", params },
    { subject: owner, context: { builder: "user" }, agent: agentId });
  const response = await fetch(node.url + path, { method: request.method, headers: request.headers, body: await request.text() });
  return (await response.json()).result;
};

test("Free token requests before and after connecting the first app", async t => {
  const app = apps.add({ owner, username: "Pebble" });
  const ownApps = async () => (await (await api("GET", "/api/me")).json()).ownApps;
  const requestCount = async () => (await db.query("select count(*)::int as n from builder_token_requests where owner = $1", [owner])).rows[0].n;

  await t.test("the first app can be requested for the account or a named bot", async () => {
    assert.deepEqual(await ownApps(), { counted: 0, unused: 0, limit: 1 });
    assert.equal((await api("POST", "/api/bots", { name: "dice", description: "Rolls dice" })).status, 201);
    for (const args of [{}, { bot: "dice" }]) {
      const result = await requestToken(args, args.bot ?? "connect");
      assert.equal(result.resultType, "input_required");
    }
    assert.equal((await api("POST", "/api/apps", { token: app.token })).status, 200);
    assert.deepEqual(await ownApps(), { counted: 1, unused: 1, limit: 1 });
  });

  await t.test("a second app is refused before a card is sent and the existing token can be replaced", async () => {
    const before = await requestCount();
    for (const args of [{}, { bot: "dice" }]) {
      const result = await requestToken(args, `second-${args.bot ?? "connect"}`);
      assert.equal(result.isError, true);
      const text = result.content[0].text;
      assert.match(text, /You've reached your Free plan limit of 1 custom Discord app/);
      assert.match(text, /Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15/);
      assert.match(text, /See plans at https:\/\/bots\.example\/credits/);
      assert.match(text, /No token card was sent/);
      assert.match(text, /One of their Discord apps runs no bot \(list_apps\)/);
    }
    assert.equal(await requestCount(), before);
    const connect = await api("POST", "/api/apps", { token: apps.add({ owner }).token });
    assert.equal(connect.status, 402);
    const { error } = await connect.json();
    assert.deepEqual([error.code, error.resource, error.limit, error.current], ["tier_limit", "byob", 1, 1]);

    const replace = await requestToken({ app: app.id }, "replace-token");
    assert.equal(replace.resultType, "input_required");
    assert.equal(replace.inputRequests.input_1.params.message, "Add a new bot token for Pebble");
  });
});
