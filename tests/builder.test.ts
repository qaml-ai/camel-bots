// The builder's definition reaching live agents when it changes, and its tools accepting identity tokens for every
// URL the app answers at (src/api/builder.ts). camelRun faked at its HTTP API; tokens signed by the SDK's testRuntime.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { testRuntime } from "@camelai/run/testing";
import { BUILDER_INSTRUCTIONS, Builder, definitionKey, legacyDefinitionKey, userAgentKey } from "../src/api/builder.ts";

/** camelRun's definitions API: the upsert answers `definition` (as stored), PATCHes are recorded. */
async function fakeCamelRun() {
  const patches: Array<{ path: string; body: any }> = [];
  const keys: string[] = [];
  let definition: Record<string, unknown> & { id: string } = { id: "def_builder", revision: 1, createdAt: 0, updatedAt: 0 };
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    const send = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = req.url!.split("?")[0];
    if (path === "/v1/me") return send({ tenant: "test", via: "key" });
    if (req.method === "POST" && path === "/v1/definitions") {
      keys.push(String(req.headers["idempotency-key"]));
      return send({ ...body, ...definition });
    }
    if (req.method === "PATCH" && path === `/v1/definitions/${definition.id}`) {
      patches.push({ path, body });
      return send({ ...definition, applied: [{ agent: "agent_1", requestId: "r1", status: "updated" }] });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    patches, keys,
    set: (next: Record<string, unknown>) => { definition = { ...definition, ...next }; },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

const camelRun = await fakeCamelRun();
after(() => camelRun.close());

const builder = (options: { publicAliases?: string[]; fetch?: typeof fetch; publicUrl?: string } = {}) => new Builder({
  db: null as never, auth: null as never,
  // Every bot belongs to someone else: a call that gets past the token check is answered with that error.
  bots: { owned: async () => { throw new Error("not yours"); } } as never,
  camelRun: { url: camelRun.url, apiKey: "camelrun-key", ...(options.fetch ? { fetch: options.fetch } : {}) },
  publicUrl: options.publicUrl ?? "https://bots.camelai.com",
  ...(options.publicAliases ? { publicAliases: options.publicAliases } : {}),
});

test("a definition this upsert changed (a new revision) is applied to live agents; an unchanged one is not", async () => {
  camelRun.set({ revision: 1, updatedAt: Date.now() });
  await builder().definitionId();
  assert.equal(camelRun.patches.length, 0, "a first revision has no agents on an older one");

  camelRun.set({ revision: 3, updatedAt: Date.now() - 3600_000 });
  await builder().definitionId();
  assert.equal(camelRun.patches.length, 0, "unchanged: its last update is old");

  camelRun.set({ revision: 4, updatedAt: Date.now() });
  const id = await builder().definitionId();
  assert.equal(id, "def_builder");
  assert.deepEqual(camelRun.patches, [{ path: "/v1/definitions/def_builder", body: { revision: 4, apply: "all" } }]);
});

test("the tools accept identity tokens for the public URL and its aliases, and no other", async () => {
  const runtime = await testRuntime({ url: camelRun.url });
  const fetchVia = ((input: RequestInfo | URL, init?: RequestInit) =>
    new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/.well-known/") ? runtime.fetch(input as never, init) : fetch(input, init)) as typeof fetch;
  const handler = await builder({ publicAliases: ["https://bots-next.camelai.com"], fetch: fetchVia }).toolServer();
  const call = async (audience: string) => {
    const request = await runtime.request(audience, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_bots", arguments: {} } }, { subject: "u1", context: { bot: "b1" } });
    // Served at the same path whatever name the token was for (the ALB answers every name).
    return handler(new Request("https://bots.camelai.com/builder/mcp", { method: "POST", headers: request.headers, body: await request.text() }));
  };
  for (const audience of ["https://bots.camelai.com/builder/mcp", "https://bots-next.camelai.com/builder/mcp"]) {
    const response = await call(audience);
    assert.equal(response.status, 200, audience);
    assert.match(await response.text(), /not a camel-builder chat/, `${audience}: past the token check, refused for its (per-bot) agent`);
  }
  assert.equal((await call("https://elsewhere.example/builder/mcp")).status, 401);
});

test("each environment has its own definition key; production's is camel-builder", async () => {
  assert.equal(definitionKey("https://bots.camelai.com"), "camel-builder");
  assert.equal(definitionKey("https://bots.camelai.com/"), "camel-builder");
  assert.equal(definitionKey("https://bots-next.camelai.com"), "camel-builder-bots-next-camelai-com");
  assert.equal(definitionKey("https://insight-pressure-potter-asthma.trycloudflare.com"), "camel-builder-insight-pressure-potter-asthma-trycloudflare-com");
  assert.equal(definitionKey("http://localhost:8787"), "camel-builder-localhost-8787");
  assert.match(definitionKey(`https://${"a".repeat(100)}.example`), /^[A-Za-z0-9_-]{1,80}$/);
  // The per-bot agents' definition, which nothing makes or applies any more (the cleanup deletes it).
  assert.equal(legacyDefinitionKey("https://bots.camelai.com"), "camel-bots-builder");
  assert.equal(legacyDefinitionKey("https://bots-next.camelai.com"), "camel-bots-builder-bots-next-camelai-com");

  camelRun.set({ revision: 1, updatedAt: 0 });
  camelRun.keys.length = 0;
  await builder().definitionId();
  await builder({ publicUrl: "https://dev-tunnel.trycloudflare.com" }).definitionId();
  assert.deepEqual(camelRun.keys, ["camel-builder", "camel-builder-dev-tunnel-trycloudflare-com"]);
});

test("each user's agent key is per environment too: a dev tunnel never shares production's agents", () => {
  const user = "300000000000000001";
  assert.equal(userAgentKey("https://bots.camelai.com", user), `camel-builder-${user}`);
  const dev = userAgentKey("https://dev-tunnel.trycloudflare.com", user);
  assert.match(dev, new RegExp(`^camel-builder-[0-9a-f]{8}-${user}$`));
  assert.notEqual(userAgentKey("https://bots-next.camelai.com", user), dev);
  assert.equal(userAgentKey("https://dev-tunnel.trycloudflare.com/", user), dev);
  assert.match(userAgentKey("https://bots-next.camelai.com", "9".repeat(21)), /^[A-Za-z0-9_-]{1,80}$/);
  assert.throws(() => userAgentKey("https://bots.camelai.com", "a/b"));
});

test("the system prompt fits a definition's 32,000 characters, with room to grow: the SDK's types are a tool's answer", () => {
  // Headroom for what is added later; past it, move more out of the prompt (as the types were).
  assert.ok(BUILDER_INSTRUCTIONS.trim().length <= 28_000, `${BUILDER_INSTRUCTIONS.trim().length} characters`);
  assert.doesNotMatch(BUILDER_INSTRUCTIONS, /declare module "camel-bots"/);
  assert.match(BUILDER_INSTRUCTIONS, /`read_sdk_reference` returns them in full/);
});

test("a definition whose tools are not at this app's public URL or an alias is never applied to live agents", async () => {
  camelRun.patches.length = 0;
  // As if the stored definition named someone else's tunnel (what a dev node sharing the tenant did, before keys
  // were per environment).
  camelRun.set({ revision: 6, updatedAt: Date.now(), mcpServers: [{ name: "bot", url: "https://someone.trycloudflare.com/builder/mcp" }] });
  const errors = console.error;
  const refused: string[] = [];
  console.error = (line: string) => void refused.push(line);
  try { assert.equal(await builder({ publicAliases: ["https://bots-next.camelai.com"] }).definitionId(), "def_builder"); }
  finally { console.error = errors; }
  assert.deepEqual(camelRun.patches, []);
  assert.match(refused.join("\n"), /builder_definition_apply_refused/);

  // Its own URL, or an alias: applied.
  camelRun.set({ revision: 7, updatedAt: Date.now(), mcpServers: [{ name: "bot", url: "https://bots-next.camelai.com/builder/mcp" }] });
  await builder({ publicAliases: ["https://bots-next.camelai.com"] }).definitionId();
  assert.deepEqual((camelRun.patches as Array<{ body: unknown }>).map((p) => p.body), [{ revision: 7, apply: "all" }]);
  camelRun.set({ mcpServers: undefined });
});
