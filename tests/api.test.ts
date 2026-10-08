// The web API (src/api) on a real node: Postgres, v8-exec and SQLite, with Discord faked at its HTTP boundary (OAuth,
// the user's and the app's REST calls) and camelRun faked at its HTTP API and its identity tokens (testRuntime).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { crc32, inflateRawSync } from "node:zlib";
import { testRuntime } from "@camelai/run/testing";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import type { CommandEvent } from "../src/types.ts";
import { openapi } from "../scripts/openapi.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { FakeApps, FakeRest, ed25519, snowflake } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const OTHER_GUILD = "100000000000000003";
const CHANNEL = "200000000000000002";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: "abc" },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};

test("openapi.json is generated from the API's schemas (npm run openapi)", () => {
  assert.deepEqual(JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8")), JSON.parse(JSON.stringify(openapi())));
});

/** A zip's files by path, in order (its local headers: deflated or stored). */
function unzip(archive: Buffer): Record<string, string> {
  const files: Record<string, string> = {};
  let at = 0;
  while (archive.readUInt32LE(at) === 0x04034b50) {
    const [method, size, nameLength, extra] = [archive.readUInt16LE(at + 8), archive.readUInt32LE(at + 18), archive.readUInt16LE(at + 26), archive.readUInt16LE(at + 28)];
    const name = archive.subarray(at + 30, at + 30 + nameLength).toString();
    const data = archive.subarray(at + 30 + nameLength + extra, at + 30 + nameLength + extra + size);
    const content = method === 8 ? inflateRawSync(data) : data;
    assert.equal(crc32(content), archive.readUInt32LE(at + 14));
    files[name] = content.toString();
    at += 30 + nameLength + extra + size;
  }
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(archive.readUInt16LE(archive.length - 12), Object.keys(files).length);
  return files;
}

/** camelRun's agent and volume API as the SDK calls it, recording what it was asked. */
async function fakeCamelRun() {
  const calls: Array<{ method: string; path: string; body: any; headers: IncomingMessage["headers"] }> = [];
  const agents = new Map<string, { id: string; body: any; mounts: Array<Record<string, unknown>> }>();
  const volumes = new Map<string, { seq: number; files: Map<string, { content: Buffer; version: number }> }>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const json = String(req.headers["content-type"] ?? "").startsWith("application/json");
    const body = json && raw.length ? JSON.parse(raw.toString()) : null;
    calls.push({ method: req.method!, path: req.url!, body, headers: req.headers });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = req.url!.split("?")[0];
    if (path === "/v1/me") return send(200, { tenant: "test", via: "key", defaultModel: "anthropic/claude-sonnet-5" });
    if (req.method === "POST" && path === "/v1/definitions") return send(200, { id: "def_builder", revision: 1, createdAt: 0, updatedAt: 0, ...body });
    if (req.method === "POST" && path === "/v1/agents") {
      const key = String(req.headers["idempotency-key"]);
      // A new agent gets a workspace of its own.
      const agent = agents.get(key) ?? { id: `client_${createHash("sha1").update(key).digest("hex")}`, body, mounts: [{ volumeId: `vol_${createHash("sha1").update(key).digest("hex").slice(0, 24)}`, path: "/workspace", mode: "rw" }] };
      agent.body = body;
      agents.set(key, agent);
      return send(200, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null });
    }
    const credentials = /^\/v1\/agents\/([^/]+)\/credentials$/.exec(path);
    const known = credentials && agents.get(decodeURIComponent(credentials[1]));
    if (known) return send(200, { id: known.id, token: `agent-token-${known.id}`, expiresAt: null });
    const deleted = req.method === "DELETE" && /^\/v1\/agents\/([^/]+)$/.exec(path);
    if (deleted) {
      // Only an operator (the API key) deletes an agent.
      if (req.headers.authorization !== "Bearer camelrun-key") return send(401, { error: { code: "unauthorized", message: "an operator's call" } });
      for (const [key, agent] of agents) if (agent.id === deleted[1]) agents.delete(key);
      return send(200, { deleted: true });
    }
    const mounts = /^\/v1\/agents\/([^/]+)\/mounts$/.exec(path);
    const mounted = mounts && [...agents.values()].find(agent => agent.id === mounts[1]);
    if (mounted && req.method === "GET") return send(200, mounted.mounts);
    if (mounted && req.method === "PUT") return send(200, mounted.mounts = body.mounts);
    const browser = /^\/v1\/agents\/([^/]+)\/browser-tokens$/.exec(path);
    if (req.method === "POST" && browser) return send(200, { token: `browser-${browser[1]}`, expiresAt: Date.now() + 900_000, agentId: browser[1], url: "http://camelrun.test" });
    if (req.method === "POST" && path === "/v1/volumes") {
      const id = `vol_${randomBytes(12).toString("hex")}`;
      volumes.set(id, { seq: 0, files: new Map() });
      return send(200, { id, name: body?.name ?? "", createdAt: Date.now(), seq: 0, files: 0, bytes: 0 });
    }
    const [, id, file] = /^\/v1\/volumes\/(vol_[0-9a-f]{24})(?:\/files(\/.*)?)?$/.exec(path) ?? [];
    const volume = id ? volumes.get(id) : undefined;
    if (!volume) return send(404, { error: { code: "not_found", message: `fake camelRun has no ${req.method} ${path}` } });
    const entry = (name: string, value: { content: Buffer; version: number }) => ({ path: name, version: value.version, size: value.content.length, updatedAt: 0, contentType: "text/plain" });
    if (file === undefined && path.endsWith("/files")) return send(200, { files: [...volume.files].sort(([a], [b]) => a < b ? -1 : 1).map(([name, value]) => entry(name, value)) });
    if (file === undefined && req.method === "GET") return send(200, { id, name: "", createdAt: 0, seq: volume.seq, files: volume.files.size, bytes: 0 });
    if (file === undefined && req.method === "DELETE") { volumes.delete(id); return send(200, { deleted: true }); }
    const name = decodeURIComponent(file!);
    if (req.method === "PUT") {
      volume.files.set(name, { content: raw, version: ++volume.seq });
      return send(200, entry(name, volume.files.get(name)!));
    }
    const found = volume.files.get(name);
    if (!found) return send(404, { error: { code: "not_found", message: `${name} does not exist` } });
    if (req.method === "DELETE") { volume.files.delete(name); return send(200, { path: name, deleted: true, seq: ++volume.seq }); }
    res.writeHead(200, { "content-type": "text/plain", "x-file-version": String(found.version) });
    res.end(found.content);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { calls, agents, volumes, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
}

test("the web API: sign-in, owners only, drafts, preview isolation, release and rollback, bindings, install, the builder", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const runtime = await testRuntime({ url: camelRun.url });
  const v8 = new V8Exec({ prespawn: 2 });
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });

  // Discord: OAuth (codes name the user), the user's own calls (tokens name the user), and the app's.
  const verifiers = new Map<string, string>();
  const challenges = new Map<string, string>();
  const apps = new FakeApps();
  let failProfile = false;
  discord.handler = async req => {
    if (failProfile && req.method === "PATCH" && req.path === "/users/@me") return { status: 429, headers: { "retry-after": "1800" }, body: { message: "You are being rate limited.", retry_after: 1800, global: false } };
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const form = new URLSearchParams(req.body);
      if (form.get("grant_type") === "authorization_code" && form.get("code")!.startsWith("install-")) {
        return { body: { access_token: "installer", guild: { id: GUILD, name: "Test server" } } };
      }
      const [user, challengeKey] = form.get("code")!.split(":");
      verifiers.set(challengeKey, form.get("code_verifier") ?? "");
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) {
      return { body: [
        { id: GUILD, name: "Test server", icon: null, owner: user === "ana", permissions: user === "ana" ? "8" : "0" },
        { id: OTHER_GUILD, name: "Elsewhere", icon: "i", owner: false, permissions: String(1 << 5) },
      ] };
    }
    if (req.path === `/guilds/${GUILD}/channels`) {
      return { body: [
        { id: "200000000000000010", name: "Bots", type: 4, position: 0 },
        { id: "200000000000000011", name: "commands", type: 0, position: 0, parent_id: "200000000000000010" },
        { id: CHANNEL, name: "general", type: 0, position: 1 },
        { id: "200000000000000009", name: "Voice", type: 2 },
      ] };
    }
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };

  const { pool } = await testDatabase();
  const db = pool();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "api-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: "camelrun-key", fetch: (input, init) => new URL(input instanceof Request ? input.url : String(input)).pathname.startsWith("/.well-known/") ? runtime.fetch(input, init) : fetch(input, init) },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;

  // Sign in: the redirect carries a state and a PKCE challenge, the callback exchanges the code with its verifier.
  const signIn = async (user: keyof typeof USERS) => {
    const start = await fetch(`${base}/auth/discord`, { redirect: "manual" });
    assert.equal(start.status, 302);
    const authorize = new URL(start.headers.get("location")!);
    assert.equal(authorize.origin + authorize.pathname, "https://discord.test/oauth2/authorize");
    assert.equal(authorize.searchParams.get("scope"), "identify guilds");
    assert.equal(authorize.searchParams.get("redirect_uri"), `${publicUrl}/auth/discord/callback`);
    const state = authorize.searchParams.get("state")!;
    challenges.set(state, authorize.searchParams.get("code_challenge")!);
    const callback = await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" });
    assert.equal(callback.headers.get("location"), "/");
    const cookie = callback.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax; Max-Age=2592000/);
    assert.equal(createHash("sha256").update(verifiers.get(state)!).digest("base64url"), challenges.get(state));
    // The state is used up.
    const again = await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" });
    assert.match(again.headers.get("location")!, /signinError=signin_expired/);
    return cookie.split(";")[0];
  };
  const ana = await signIn("ana");
  const bo = await signIn("bo");

  const call = async (cookie: string | null, method: string, path: string, json?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, {
      method, redirect: "manual",
      headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}), ...headers },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const type = response.headers.get("content-type") ?? "";
    return { status: response.status, body: type.includes("json") ? await response.json() : type.includes("sqlite") ? new Uint8Array(await response.arrayBuffer()) : await response.text() };
  };

  assert.deepEqual((await call(ana, "GET", "/api/me")).body, { id: USERS.ana.id, name: "Ana", avatarUrl: `https://cdn.discordapp.com/avatars/${USERS.ana.id}/abc.png` });
  assert.deepEqual((await call(null, "GET", "/api/me")).body, { error: { code: "unauthenticated", message: "Sign in first" } });
  assert.equal((await call(`${ana}x`, "GET", "/api/me")).status, 401);

  // Guilds: only those the user manages, and whether the app is in them.
  await pool().query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);
  assert.deepEqual((await call(ana, "GET", "/api/guilds")).body, [
    { id: GUILD, name: "Test server", iconUrl: null, canManage: true, botInstalled: true },
    { id: OTHER_GUILD, name: "Elsewhere", iconUrl: `https://cdn.discordapp.com/icons/${OTHER_GUILD}/i.png`, canManage: true, botInstalled: false },
  ]);
  assert.deepEqual((await call(bo, "GET", "/api/guilds")).body.map((guild: { id: string }) => guild.id), [OTHER_GUILD]);

  // CSRF: a mutation needs X-Requested-With, and the app's own Origin.
  assert.equal((await fetch(`${base}/api/bots`, { method: "POST", headers: { cookie: ana, "content-type": "application/json" }, body: "{}" })).status, 403);
  assert.equal((await call(ana, "POST", "/api/bots", { name: "x", description: "y" }, { origin: "https://evil.example" })).status, 403);

  // Create: from the template, with a builder agent acting for its owner, about this bot.
  const created = await call(ana, "POST", "/api/bots", { name: "Counter Bot", description: "Counts things" });
  assert.equal(created.status, 201);
  const bot = created.body;
  assert.deepEqual({ ...bot, id: undefined, updatedAt: undefined }, { id: undefined, name: "counter-bot", description: "Counts things", avatarEmoji: "🤖", status: "draft", releasedVersion: null, draftChanged: true, lastActivityAt: null, bindings: [], app: null, updatedAt: undefined });
  const agent = camelRun.agents.get(`builder-${bot.id}`)!;
  assert.equal(agent.body.subject, USERS.ana.id);
  assert.deepEqual(agent.body.context, { bot: bot.id });
  assert.equal(agent.body.definition, "def_builder");
  const definition = camelRun.calls.find(entry => entry.path === "/v1/definitions")!.body;
  assert.deepEqual(definition.mcpServers, [{ name: "bot", url: `${publicUrl}/builder/mcp`, auth: { type: "runtime" }, exposure: "direct" }]);
  // It works on the draft with camelRun's file tools, in the bot's own volume at /bot (seeded with the template), and
  // keeps its own workspace.
  assert.equal(definition.fileTools, true);
  const [draftVolume] = camelRun.volumes.keys();
  assert.deepEqual(agent.mounts, [{ volumeId: draftVolume, path: "/bot", mode: "rw" }, { volumeId: agent.mounts[1].volumeId, path: "/workspace", mode: "rw" }]);
  const volume = camelRun.volumes.get(draftVolume)!;
  assert.deepEqual([...volume.files.keys()], ["/bot.ts"]);
  assert.equal(volume.files.get("/bot.ts")!.content.toString(), (await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content);
  assert.match(definition.systemPrompt, /You build Discord bots for camel-bots/);
  assert.match(definition.systemPrompt, /Every table needs a `PRIMARY KEY`/);
  assert.equal((await call(ana, "POST", "/api/bots", { name: "Bad Name!", description: "x" })).status, 400);
  // The template bundles and typechecks against the bot SDK; it answers messages and its command.
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "hello", description: "Say hello" }] }, handlers: ["message", "command"], problems: [] });

  // Nobody else sees or touches it: every route answers 404, as for a bot that does not exist.
  assert.deepEqual((await call(bo, "GET", "/api/bots")).body, []);
  for (const [method, path, json] of [
    ["GET", `/api/bots/${bot.id}`], ["PATCH", `/api/bots/${bot.id}`, { paused: true }], ["DELETE", `/api/bots/${bot.id}`],
    ["GET", `/api/bots/${bot.id}/files`], ["GET", `/api/bots/${bot.id}/files/bot.ts`],
    ["POST", `/api/bots/${bot.id}/check`], ["POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hi" }], ["DELETE", `/api/bots/${bot.id}/preview`],
    ["GET", `/api/bots/${bot.id}/versions`], ["POST", `/api/bots/${bot.id}/release`, {}],
    ["GET", `/api/bots/${bot.id}/versions/1/files`], ["GET", `/api/bots/${bot.id}/versions/1/files/bot.ts`], ["GET", `/api/bots/${bot.id}/versions/1/download`],
    ["POST", `/api/bots/${bot.id}/versions/1/rollback`],
    ["GET", `/api/bots/${bot.id}/install`], ["POST", `/api/bots/${bot.id}/bindings`, { guildId: OTHER_GUILD, channelId: CHANNEL }],
    ["GET", `/api/bots/${bot.id}/events`], ["GET", `/api/bots/${bot.id}/logs`], ["GET", `/api/bots/${bot.id}/export`], ["POST", `/api/bots/${bot.id}/builder/session`],
  ] as Array<[string, string, unknown?]>) {
    const answer = await call(bo, method, path, json);
    assert.equal(answer.status, 404, `${method} ${path}`);
  }

  // Drafts (the builder's to write): a counter, checked.
  const write = (path: string, content: string) => db.query(
    "insert into bot_files (bot, path, content) values ($1, $2, $3) on conflict (bot, path) do update set content = excluded.content", [bot.id, path, content]);
  const remove = (path: string) => db.query("delete from bot_files where bot = $1 and path = $2", [bot.id, path]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/files`)).body.map((file: { path: string }) => file.path), ["bot.ts"]);
  const source = `
    import type { Bot, Manifest } from "camel-bots";
    export const manifest = { commands: [{ name: "add", description: "Add one" }] } satisfies Manifest;
    export default {
      async command(event, ctx) {
        const count = ((await ctx.kv.get<number>("count")) ?? 0) + 1;
        await ctx.kv.set("count", count);
        await ctx.reply({ content: "count " + count, components: [{ type: "row", components: [{ type: "button", customId: "again", label: "Again" }] }] });
      },
    } satisfies Bot;`;
  await write("bot.ts", source);
  // The web app only reads the code: the builder writes it.
  assert.equal((await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source })).status, 405);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/files/bot.ts`)).status, 405);
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "add", description: "Add one" }] }, handlers: ["command"], problems: [] });
  // Untyped handlers still bundle; their type errors are reported with file and line.
  await write("bot.ts", source.replace("} satisfies Bot;", "};"));
  const untyped = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.equal(untyped.ok, false);
  assert.deepEqual([untyped.manifest, untyped.handlers], [{ commands: [{ name: "add", description: "Add one" }] }, ["command"]]);
  assert.deepEqual(untyped.problems[0], { file: "bot.ts", line: 5, message: "Parameter 'event' implicitly has an 'any' type." });
  // Type errors block a release (with the problems), not a preview.
  const refused = await call(ana, "POST", `/api/bots/${bot.id}/release`, {});
  assert.equal(refused.status, 422);
  assert.equal(refused.body.error.code, "draft_invalid");
  assert.deepEqual(refused.body.error.problems, untyped.problems);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body, []);
  // (A message: this bot has no message handler, so the preview database stays as it is.)
  const untypedPreview = (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hi" })).body;
  assert.deepEqual([untypedPreview.outcome.ok, untypedPreview.actions], [true, []]);
  await write("bot.ts", source);
  await write("broken.ts", "export const x = (;");
  await write("bot.ts", `import "./broken";\n${source}`);
  const broken = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.deepEqual([broken.ok, broken.manifest, broken.handlers], [false, undefined, undefined]);
  assert.equal(broken.problems[0].file, "broken.ts");
  assert.equal(broken.problems[0].line, 1);
  await remove("broken.ts");
  await write("bot.ts", source);

  // Preview: the draft runs against its own database; its Discord actions are recorded.
  const preview = async () => (await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "add" })).body;
  const first = await preview();
  assert.equal(first.outcome.ok, true, first.outcome.error);
  assert.equal(first.actions[0].type, "reply");
  assert.equal(first.actions[0].message.content, "count 1");
  assert.equal(first.actions[0].message.components[0].components[0].custom_id, `b:${bot.id}:again`);
  assert.equal((await preview()).actions[0].message.content, "count 2");
  assert.equal(discord.find("POST", /\/webhooks\//).length + discord.find("PATCH", /\/webhooks\//).length, 0);

  // Release: a new version from the draft; the live bot has its own database, which the preview never touched.
  await write("NOTES.md", "v1 notes");
  const released = await call(ana, "POST", `/api/bots/${bot.id}/release`, {});
  assert.deepEqual(released.body, {
    version: 1, createdAt: released.body.createdAt, released: true, manifest: { commands: ["add"], schedules: [] },
    releasedBy: { id: USERS.ana.id, name: "Ana" }, hasSources: true, rolledBackFrom: null,
  });
  await remove("NOTES.md");
  // Its sources are stored with it (notes included), as they were released.
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions/1/files`)).body, [
    { path: "NOTES.md", size: 8 }, { path: "bot.ts", size: Buffer.byteLength(source) },
  ]);
  const afterRelease = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([afterRelease.status, afterRelease.draftChanged, afterRelease.lastActivityAt], ["live", false, null]);
  // Notes are not part of what a release bundles; code is.
  await write("NOTES.md", "ideas");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await write("bot.ts", `${source}\n// later`);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, true);
  await write("bot.ts", source);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await remove("NOTES.md");
  const live = async () => {
    const event: CommandEvent = { kind: "command", bot: bot.id, guild: GUILD, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token: `t-${snowflake()}` } };
    const result = await node!.dispatcher.dispatch(event);
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    return discord.find("PATCH", `/webhooks/${APP}/${event.interaction.token}/messages/@original`)[0].body.content;
  };
  assert.equal(await live(), "count 1");
  assert.equal((await preview()).actions[0].message.content, "count 3");
  assert.equal(await live(), "count 2");
  // A reset starts the preview database afresh, and leaves the live one alone; the old generation's storage is deleted.
  const stores = async () => (await db.query("select bot from bot_owners where bot like $1 order by bot", [`${bot.id}%`])).rows.map(row => row.bot);
  assert.deepEqual(await stores(), [bot.id, `${bot.id}--preview-1`]);
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/preview`)).status, 204);
  assert.deepEqual(await stores(), [bot.id]);
  assert.equal((await db.query("select count(*)::int as n from bot_log where bot = $1", [`${bot.id}--preview-1`])).rows[0].n, 0);
  assert.equal((await preview()).actions[0].message.content, "count 1");
  assert.equal(await live(), "count 3");
  const exported = (await call(ana, "GET", `/api/bots/${bot.id}/export`)).body as Uint8Array;
  assert.equal(Buffer.from(exported.subarray(0, 15)).toString(), "SQLite format 3");

  // A second version, then a rollback to the first.
  await write("bot.ts", source.replace(`"add", description: "Add one"`, `"add", description: "Add one" }, { name: "show", description: "Show"`));
  // The draft's hash agrees with Postgres's however its text is spelled (bytes, not UTF-16 units).
  await write("lib/unicode.ts", "export const party = \"🎉 é ü 中\";");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).body.version, 2);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await remove("lib/unicode.ts");
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; released: boolean; manifest: unknown }) => [entry.version, entry.released, entry.manifest]),
    [[2, true, { commands: ["add", "show"], schedules: [] }], [1, false, { commands: ["add"], schedules: [] }]]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/lib/unicode.ts`)).body.content, "export const party = \"🎉 é ü 中\";");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/nope.ts`)).status, 404);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/..%2Fx.ts`)).status, 400);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/9/files`)).body.error.code, "not_found");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/x/files`)).status, 404);

  // The download: a zip of the version's files in a folder, and a manifest.
  const download = await fetch(`${base}/api/bots/${bot.id}/versions/2/download`, { headers: { cookie: ana } });
  assert.equal(download.headers.get("content-type"), "application/zip");
  assert.equal(download.headers.get("content-disposition"), `attachment; filename="counter-bot-v2.zip"`);
  const archive = unzip(Buffer.from(await download.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), ["counter-bot-v2/bot.ts", "counter-bot-v2/lib/unicode.ts", "counter-bot-v2/camel-bots-version.json"]);
  assert.equal(archive["counter-bot-v2/lib/unicode.ts"], "export const party = \"🎉 é ü 中\";");
  assert.equal(archive["counter-bot-v2/bot.ts"], (await call(ana, "GET", `/api/bots/${bot.id}/versions/2/files/bot.ts`)).body.content);
  const described = JSON.parse(archive["counter-bot-v2/camel-bots-version.json"]);
  assert.deepEqual({ ...described, createdAt: undefined, sourceHash: undefined }, {
    bot: bot.id, name: "counter-bot", version: 2, createdAt: undefined, releasedBy: "Ana", rolledBackFrom: null, entry: "bot.ts",
    commands: ["add", "show"], schedules: [], sourceHash: undefined, files: ["bot.ts", "lib/unicode.ts"],
  });
  assert.match(described.sourceHash, /^[0-9a-f]{64}$/);

  // A rollback releases a new version made from the old one (history only grows), and the saved code and the builder's
  // draft become its files.
  await write("bot.ts", `${source}\n// unreleased work`);
  volume.files.set("/scratch.ts", { content: Buffer.from("unsaved"), version: ++volume.seq });
  const rolledBack = await call(ana, "POST", `/api/bots/${bot.id}/versions/1/rollback`);
  assert.equal(rolledBack.status, 200, JSON.stringify(rolledBack.body));
  assert.deepEqual({ ...rolledBack.body, createdAt: undefined }, {
    version: 3, createdAt: undefined, released: true, manifest: { commands: ["add"], schedules: [] },
    releasedBy: { id: USERS.ana.id, name: "Ana" }, hasSources: true, rolledBackFrom: 1,
  });
  const afterRollback = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([afterRollback.releasedVersion, afterRollback.draftChanged], [3, false]);
  const filesOf = async (path: string) => Object.fromEntries(await Promise.all((await call(ana, "GET", path)).body.map(async (file: { path: string }) =>
    [file.path, (await call(ana, "GET", `${path}/${file.path}`)).body.content])));
  const v1 = await filesOf(`/api/bots/${bot.id}/versions/1/files`);
  assert.deepEqual(await filesOf(`/api/bots/${bot.id}/versions/3/files`), v1);
  assert.deepEqual(await filesOf(`/api/bots/${bot.id}/files`), v1);
  assert.deepEqual(Object.fromEntries([...volume.files].map(([path, file]) => [path.slice(1), file.content.toString()])), v1);
  assert.equal((await db.query("select saved_seq from app_bots where bot = $1", [bot.id])).rows[0].saved_seq, String(volume.seq));
  const v1Script = (await db.query("select version, script from bot_versions where bot = $1 and version in (1, 3) order by version", [bot.id])).rows;
  assert.equal(v1Script[1].script, v1Script[0].script);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; released: boolean }) => [entry.version, entry.released]), [[3, true], [2, false], [1, false]]);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/versions/9/rollback`)).status, 404);
  // The old re-pointing rollback is gone.
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/rollback`, { version: 1 })).status, 404);
  // A version released before sources were kept: listed as such, and not readable or rolled back to.
  const legacy = await node.versions.create(bot.id, v1Script[0].script, { commands: [{ name: "add", description: "Add one" }] });
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body[0].hasSources, false);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/${legacy.version}/files`)).body.error.code, "source_not_recorded");
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/versions/${legacy.version}/download`)).body.error.code, "source_not_recorded");
  const refusedRollback = await call(ana, "POST", `/api/bots/${bot.id}/versions/${legacy.version}/rollback`);
  assert.deepEqual([refusedRollback.status, refusedRollback.body.error.code], [409, "source_not_recorded"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.releasedVersion, 3);
  await db.query("delete from bot_versions where bot = $1 and version = $2", [bot.id, legacy.version]);
  // A version whose script no longer loads on the runtime as it is now: refused, nothing released.
  const stale = await node.versions.create(bot.id, "throw new Error('needs an older host')", { commands: [{ name: "add", description: "Add one" }] }, { sources: v1 });
  const refusedStale = await call(ana, "POST", `/api/bots/${bot.id}/versions/${stale.version}/rollback`);
  assert.deepEqual([refusedStale.status, refusedStale.body.error.code], [409, "version_incompatible"]);
  assert.match(refusedStale.body.error.message, /needs an older host/);
  assert.deepEqual((await db.query("select max(version)::int as v from bot_versions where bot = $1", [bot.id])).rows[0].v, stale.version);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.releasedVersion, 3);
  await db.query("delete from bot_versions where bot = $1 and version = $2", [bot.id, stale.version]);

  // Events and logs.
  const events = (await call(ana, "GET", `/api/bots/${bot.id}/events`)).body;
  assert.equal(events.items.length, 3);
  assert.deepEqual(events.items.map((event: { kind: string; ok: boolean }) => [event.kind, event.ok]), [["command", true], ["command", true], ["command", true]]);
  // What each was for, who did it, and where (the channel is not one the bot is in yet, so it has no name here).
  assert.deepEqual([events.items[0].name, events.items[0].user, events.items[0].channelName], ["add", { id: USERS.ana.id, name: "Ana" }, null]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.lastActivityAt, events.items[0].at);
  assert.equal(events.nextCursor, null);

  // Live: new events and logs stream as they are recorded.
  const stream = await fetch(`${base}/api/bots/${bot.id}/live`, { headers: { cookie: ana } });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body!.getReader();
  let received = "";
  const until = async (pattern: RegExp) => {
    while (!pattern.test(received)) received += new TextDecoder().decode((await reader.read()).value);
  };
  await until(/: live/);
  await live();
  await until(/event: event\ndata: \{[^\n]*"kind":"command"/);
  await reader.cancel();
  assert.equal((await fetch(`${base}/api/bots/${bot.id}/live`, { headers: { cookie: bo } })).status, 404);

  // The builder's chat route answers only the bot's owner.
  assert.equal((await call(bo, "POST", `/api/bots/${bot.id}/builder`, { action: "token" })).status, 401);
  assert.equal((await call(null, "POST", `/api/bots/${bot.id}/builder`, { action: "token" })).status, 401);
  const chatToken = await call(ana, "POST", `/api/bots/${bot.id}/builder`, { action: "token" });
  assert.equal(chatToken.status, 200, JSON.stringify(chatToken.body));
  assert.equal(chatToken.body.agentId, agent.id);
  assert.deepEqual(camelRun.agents.get(`builder-${bot.id}`)!.body.context, { bot: bot.id });
  assert.equal(camelRun.agents.get(`builder-${bot.id}`)!.body.subject, USERS.ana.id);

  // Bindings: a channel of a guild the user manages; channels come from the app's view of the guild.
  assert.deepEqual((await call(ana, "GET", `/api/guilds/${GUILD}/channels`)).body, [
    { id: CHANNEL, name: "general", category: null },
    { id: "200000000000000011", name: "commands", category: "Bots" },
  ]);
  assert.equal((await call(bo, "GET", `/api/guilds/${GUILD}/channels`)).status, 403);
  const bound = await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: CHANNEL });
  assert.equal(bound.status, 201, JSON.stringify(bound.body));
  assert.deepEqual(bound.body.bindings, [{ guildId: GUILD, guildName: "Test server", channelId: CHANNEL, channelName: "general" }]);
  // Now the channel has a name, events there show it.
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/events`)).body.items[0].channelName, "general");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/bindings`, { guildId: GUILD, channelId: "200000000000000009" })).status, 400);
  assert.ok(discord.find("POST", `/applications/${APP}/guilds/${GUILD}/commands`).some(request => request.body.name === "counter-bot"));
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}/bindings/${GUILD}/${CHANNEL}`)).status, 204);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}`)).body.bindings, []);

  // Install: a link with a signed state, and its callback back to the bot's page.
  const link = new URL((await call(ana, "GET", `/api/bots/${bot.id}/install?guildId=${GUILD}`)).body.url);
  assert.equal(link.searchParams.get("client_id"), APP);
  assert.equal(link.searchParams.get("redirect_uri"), `${publicUrl}/auth/install/callback`);
  const state = link.searchParams.get("state")!;
  const back = await fetch(`${base}/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, { headers: { cookie: ana }, redirect: "manual" });
  assert.equal(back.headers.get("location"), `/bots/${bot.id}?installed=1&guildId=${GUILD}`);
  const stolen = await fetch(`${base}/auth/install/callback?code=install-1&state=${encodeURIComponent(state)}&guild_id=${GUILD}`, { headers: { cookie: bo }, redirect: "manual" });
  assert.match(stolen.headers.get("location")!, /installError/);

  // The builder: a browser token for the owner, and the tools, answered only for the agent's own bot and owner.
  const session = (await call(ana, "POST", `/api/bots/${bot.id}/builder/session`)).body;
  assert.deepEqual({ ...session, expiresAt: undefined }, { agentId: agent.id, token: `browser-${agent.id}`, expiresAt: undefined, endpoint: `/api/bots/${bot.id}/builder` });
  // Opened again with nothing changed, camelRun is asked only for the token; a bot with no setup recorded (or a
  // different one) is set up again.
  const camelRunCalls = async (work: () => Promise<unknown>) => {
    const before = camelRun.calls.length;
    await work();
    return camelRun.calls.slice(before).map(entry => `${entry.method} ${entry.path.split("?")[0]}`);
  };
  const reopen = () => call(ana, "POST", `/api/bots/${bot.id}/builder/session`);
  assert.deepEqual(await camelRunCalls(reopen), [`POST /v1/agents/${agent.id}/browser-tokens`]);
  await pool().query("update app_bots set builder_setup = null where bot = $1", [bot.id]);
  assert.deepEqual(await camelRunCalls(reopen), ["POST /v1/agents", `GET /v1/agents/${agent.id}/mounts`, `POST /v1/agents/${agent.id}/browser-tokens`]);
  assert.deepEqual(await camelRunCalls(reopen), [`POST /v1/agents/${agent.id}/browser-tokens`]);
  const tools = `${publicUrl}/builder/mcp`;
  const mcp = (request: Request) => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const tool = async (name: string, args: Record<string, unknown>, identity = { subject: USERS.ana.id, context: { bot: bot.id }, agent: agent.id }) => {
    const result = await runtime.callTool(mcp, tools, name, args, identity);
    const text = (result.content[0] as { text: string }).text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };
  // The agent's file tools write the draft (here, straight into its volume); check and preview read it, save makes it
  // the bot's code, only when it checks clean.
  const saved = (await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content;
  const edit = (path: string, content: string | null) => {
    if (content === null) volume.files.delete(`/${path}`);
    else volume.files.set(`/${path}`, { content: Buffer.from(content), version: ++volume.seq });
    if (content === null) volume.seq++;
  };
  const reply = saved.replace(`"count " + count`, `word + " " + count`);
  edit("bot.ts", reply);
  const unresolved = (await tool("check", {})).value;
  assert.equal(unresolved.ok, false);
  assert.match(unresolved.problems[0].message, /word/);
  const refusedSave = (await tool("save", {})).value;
  assert.deepEqual([refusedSave.saved, refusedSave.problems], [false, unresolved.problems]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content, saved, "a draft with problems is not saved");
  edit("bot.ts", `import { word } from "./lib/words";\n${reply}`);
  edit("lib/words.ts", "export const word = 'hi';");
  edit("scratch.txt", "not part of the bot");
  edit("NOTES.md", "ideas");
  const draftChecked = (await tool("check", {})).value;
  assert.deepEqual([draftChecked.ok, draftChecked.handlers, draftChecked.ignored], [true, ["command"], ["scratch.txt"]]);
  // A preview runs the draft; the owner's preview runs the saved code.
  assert.equal((await tool("preview", { kind: "command", command: "add" })).value.actions[0].message.content, "hi 2");
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/preview`, { kind: "command", command: "add" })).body.actions[0].message.content, "count 3");
  const savedNow = (await tool("save", {})).value;
  assert.deepEqual([savedNow.saved, savedNow.handlers, savedNow.files], [true, ["command"], ["NOTES.md", "bot.ts", "lib/words.ts"]]);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/files`)).body.map((file: { path: string }) => file.path), ["NOTES.md", "bot.ts", "lib/words.ts"]);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, true);
  assert.equal((await db.query("select saved_seq from app_bots where bot = $1", [bot.id])).rows[0].saved_seq, String(volume.seq));
  // A release bundles the saved code, not the volume.
  edit("bot.ts", "this does not build (");
  const third = (await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).body;
  assert.deepEqual([third.version, third.manifest.commands], [4, ["add"]]);
  // The builder reads released versions (the bot is the agent's own, whatever its arguments say).
  const listed = (await tool("versions", {})).value;
  assert.deepEqual(listed.map((entry: { version: number; released: boolean; files: string[] }) => [entry.version, entry.released, entry.files]),
    [[4, true, ["NOTES.md", "bot.ts", "lib/words.ts"]], [3, false, ["NOTES.md", "bot.ts"]], [2, false, ["bot.ts", "lib/unicode.ts"]], [1, false, ["NOTES.md", "bot.ts"]]]);
  assert.equal((await tool("read_version_file", { version: 4, path: "/bot/lib/words.ts" })).value.content, "export const word = 'hi';");
  assert.equal((await tool("read_version_file", { version: 1, path: "NOTES.md" })).value.content, "v1 notes");
  assert.match((await tool("read_version_file", { version: 1, path: "lib/words.ts" })).value, /no file/);
  assert.equal((await tool("versions", {}, { subject: USERS.ana.id, context: { bot: "bnope" }, agent: agent.id })).error, true);
  assert.match((await tool("read_version_file", { version: 1, path: "bot.ts" }, { subject: USERS.bo.id, context: { bot: bot.id }, agent: agent.id })).value, /no longer belongs/);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/versions/1/rollback`)).body.version, 5);
  assert.equal((await tool("logs", {})).value.events.length, 4);
  // Another user's agent, or another bot: refused.
  assert.match((await tool("save", {}, { subject: USERS.bo.id, context: { bot: bot.id }, agent: `client_${"0".repeat(40)}` })).value, /no longer belongs/);
  assert.match((await tool("check", {}, { subject: USERS.ana.id, context: { bot: "bnope" }, agent: agent.id })).value, /no longer belongs/);
  // A token for another tenant is not accepted at all.
  const foreign = await runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "check", arguments: {} } }, { subject: USERS.ana.id, context: { bot: bot.id }, tenant: "someone-else" });
  assert.equal((await mcp(foreign)).status, 401);
  assert.equal((await mcp(new Request(tools, { method: "POST", body: "{}" }))).status, 401);

  // Bring your own Discord app: check a token (nothing saved), connect it (camel becomes its interactions endpoint; the
  // token never comes back), run the bot under it (its commands move), edit what Discord shows, then move back and
  // disconnect.
  const own = apps.add({ owner: USERS.ana.id, username: "Counter Deluxe", flags: 0, endpoint: "https://elsewhere.example/i", guilds: [{ id: GUILD, name: "Test server" }] });
  const checked = await call(ana, "POST", "/api/apps/check", { token: ` Bot ${own.token} ` });
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual({ ...checked.body, appName: undefined }, {
    id: own.id, botUserId: own.botUserId, name: "Counter Deluxe", appName: undefined, avatarUrl: null, description: "", messageContent: false,
    requiresCodeGrant: false, endpointElsewhere: "https://elsewhere.example/i", guildCount: 1, connected: false,
  });
  assert.equal(await db.query("select 1 from discord_apps").then(result => result.rowCount), 0, "a check saves nothing");
  assert.equal((await call(bo, "POST", "/api/apps/check", { token: own.token })).body.error.code, "not_owner");
  assert.equal((await call(ana, "POST", "/api/apps/check", { token: "nope" })).body.error.code, "invalid_token");
  const connected = await call(ana, "POST", "/api/apps", { token: own.token });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  assert.ok(!JSON.stringify(connected.body).includes(own.token), "the token never comes back");
  assert.equal(connected.body.interactionsUrl, `${publicUrl}/interactions/${own.id}`);
  assert.equal(own.endpoint, `${publicUrl}/interactions/${own.id}`);
  assert.equal(connected.body.status, "ready");
  assert.equal(connected.body.botId, null);
  const invite = new URL(connected.body.installUrl);
  assert.deepEqual([invite.searchParams.get("client_id"), invite.searchParams.get("scope"), invite.searchParams.get("integration_type")], [own.id, "bot applications.commands", "0"]);
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body.map((entry: { id: string }) => entry.id), [own.id]);
  assert.deepEqual((await call(bo, "GET", "/api/apps")).body, []);
  assert.equal((await call(bo, "GET", `/api/apps/${own.id}`)).status, 404);
  assert.equal((await call(bo, "PUT", `/api/bots/${bot.id}/app`, { appId: own.id })).status, 404);

  const moved = await call(ana, "PUT", `/api/bots/${bot.id}/app`, { appId: own.id });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.app, { id: own.id, name: "Counter Deluxe", avatarUrl: null, status: "ready" });
  // Under its own app it takes the app's name (tests below have every rule).
  assert.equal(moved.body.name, "counter-deluxe");
  assert.deepEqual(own.commands.map(command => command.name), ["add"]);
  assert.equal((await call(ana, "GET", `/api/apps/${own.id}`)).body.botId, bot.id);
  // Its channels and servers, as its own app sees them.
  const before = discord.requests.length;
  assert.equal((await call(ana, "GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`)).body.length, 2);
  assert.equal(discord.requests.slice(before).find(request => request.path === `/guilds/${GUILD}/channels`)!.headers.authorization, `Bot ${own.token}`);
  assert.equal((await call(bo, "GET", `/api/guilds/${GUILD}/channels?bot=${bot.id}`)).status, 404);
  assert.deepEqual((await call(ana, "GET", `/api/apps/${own.id}/guilds`)).body, [{ id: GUILD, name: "Test server" }]);

  // What Discord shows: name, description, custom status; Discord's limit on name changes comes back plainly.
  const edited = await call(ana, "PATCH", `/api/apps/${own.id}`, { name: "Counter Max", description: "Counts things", activity: "Counting sheep" });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.deepEqual([edited.body.name, edited.body.description, edited.body.activity], ["Counter Max", "Counts things", "Counting sheep"]);
  assert.deepEqual([own.username, own.description], ["Counter Max", "Counts things"]);
  const avatar = await call(ana, "PATCH", `/api/apps/${own.id}`, { avatar: "data:image/png;base64,iVBORw0KGgo=" });
  assert.match(avatar.body.avatarUrl, new RegExp(`/avatars/${own.botUserId}/a0+\.png`));
  assert.equal((await call(ana, "PATCH", `/api/apps/${own.id}`, { avatar: "https://example.com/a.png" })).body.error.code, "invalid_image");
  failProfile = true;
  const limited = await call(ana, "PATCH", `/api/apps/${own.id}`, { name: "Counter Ultra" });
  failProfile = false;
  assert.equal(limited.status, 429);
  assert.match(limited.body.error.message, /twice an hour\). Try again in 30 minutes/);
  assert.equal((await call(ana, "POST", `/api/apps/${own.id}/message-content`)).body.messageContent, true);
  assert.equal(own.flags & (1 << 19), 1 << 19);

  // A new token must be the same app's.
  const stranger = apps.add({ owner: USERS.ana.id });
  assert.equal((await call(ana, "PUT", `/api/apps/${own.id}/token`, { token: stranger.token })).status, 400);
  // A token that stopped working, a release meanwhile (its commands can't reach the app), then a new token: they do.
  await db.query("update discord_apps set status = 'needs_token' where application_id = $1", [own.id]);
  own.commands = [];
  assert.equal((await call(ana, "PUT", `/api/apps/${own.id}/token`, { token: own.token })).status, 200);
  assert.deepEqual(own.commands.map(command => command.name), ["add"]);

  // It runs a bot, so it can't be disconnected; move the bot back first.
  assert.equal((await call(ana, "DELETE", `/api/apps/${own.id}`)).body.error.code, "attached");
  const movedBack = await call(ana, "PUT", `/api/bots/${bot.id}/app`, { appId: null });
  assert.equal(movedBack.body.app, null);
  assert.deepEqual(own.commands, []);
  assert.equal((await call(ana, "DELETE", `/api/apps/${own.id}`)).status, 204);
  assert.deepEqual((await call(ana, "GET", "/api/apps")).body, []);

  // Pause, then delete.
  assert.equal((await call(ana, "PATCH", `/api/bots/${bot.id}`, { paused: true, avatarEmoji: "🧮" })).body.status, "paused");
  const paused = await node.dispatcher.dispatch({ kind: "command", bot: bot.id, guild: GUILD, channel: CHANNEL, user: { id: USERS.ana.id, name: "Ana" }, at: Date.now(), name: "add", options: {}, interaction: { id: snowflake(), token: "tp" } });
  assert.deepEqual(paused, { ran: false, reason: "the bot is paused" });
  assert.equal((await call(ana, "DELETE", `/api/bots/${bot.id}`)).status, 204);
  assert.deepEqual((await call(ana, "GET", "/api/bots")).body, []);
  // Its builder agent, draft volume, live and preview databases went with it.
  assert.equal(camelRun.agents.size, 0);
  assert.equal(camelRun.volumes.size, 0);
  assert.deepEqual(await stores(), []);
  assert.equal((await db.query("select count(*)::int as n from bot_log where bot like $1", [`${bot.id}%`])).rows[0].n, 0);
  assert.equal((await call(ana, "POST", "/auth/logout")).status, 204);
  assert.equal((await call(ana, "GET", "/api/me")).status, 401);
});

test("bot names: unique among an owner's bots; under its own app a bot takes the app's name and follows it", { timeout: 60_000 }, async t => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  // Nothing here runs bot code: no v8-exec process starts, so this runs without v8-exec too.
  const v8 = new V8Exec({ prespawn: 0 });
  let node: BotsNode | undefined;
  t.after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const apps = new FakeApps();
  discord.handler = async req => {
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, refresh_token: "r", expires_in: 3600 } };
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] };
    if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: CHANNEL, name: "general", type: 0, position: 0 }] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "names-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: "camelrun-key" },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;
  const signIn = async (user: keyof typeof USERS) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
  };
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const call = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const create = async (cookie: string, name: string) => {
    const created = await call(cookie, "POST", "/api/bots", { name, description: "Does things" });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.id as string;
  };
  const named = async (cookie: string, bot: string) => (await call(cookie, "GET", `/api/bots/${bot}`)).body.name;
  const code = (answer: { status: number; body: any }) => [answer.status, answer.body?.error?.code];
  const bind = async (cookie: string, bot: string) => assert.equal((await call(cookie, "POST", `/api/bots/${bot}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);

  // On Camel's app the owner names a bot: unique among their own bots (never numbered for them), not across owners.
  const mochi = await create(ana, "mochi");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "Mochi", description: "x" })), [409, "name_taken"]);
  const bosMochi = await create(bo, "mochi");
  const dice = await create(ana, "dice");
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${dice}`, { name: "mochi" })), [409, "name_taken"]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dice", description: "Rolls dice" })).status, 200);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dicey" })).body.name, "dicey");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "camel", description: "x" })), [409, "conflict"]);
  // The per-server check still applies: two bots of Camel's app in one server can't share a name.
  await bind(ana, dice);
  await bind(bo, bosMochi);
  assert.deepEqual(code(await call(bo, "PATCH", `/api/bots/${bosMochi}`, { name: "dicey" })), [409, "conflict"]);

  // Moving onto its own app, a bot takes the app's name, numbered when another of the owner's bots has it, and no
  // server's other bots constrain it there.
  const bosDicey = await create(bo, "dicey-bot");
  await bind(bo, bosDicey);
  const diceyApp = apps.add({ username: "Dicey Bot" });
  assert.equal((await call(ana, "POST", "/api/apps", { token: diceyApp.token })).status, 200);
  const movedDice = await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: diceyApp.id });
  assert.equal(movedDice.status, 200, JSON.stringify(movedDice.body));
  assert.deepEqual([movedDice.body.name, movedDice.body.app.name, movedDice.body.bindings.length], ["dicey-bot", "Dicey Bot", 1]);
  const pebble = await create(ana, "pebble");
  const pebbleApp = apps.add({ username: "Pebble" });
  await call(ana, "POST", "/api/apps", { token: pebbleApp.token });
  assert.equal((await call(ana, "PUT", `/api/bots/${mochi}/app`, { appId: pebbleApp.id })).body.name, "pebble-2");
  // Its name is the app's: renamed only by renaming the app; other changes go through.
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${mochi}`, { name: "rocky" })), [409, "name_from_app"]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${mochi}`, { name: "pebble-2", description: "Still pebble" })).status, 200);
  // Owners' names stay unique whichever app a bot is on.
  assert.deepEqual(code(await call(ana, "PATCH", `/api/bots/${pebble}`, { name: "dicey-bot" })), [409, "name_taken"]);

  // When the app's name changes (an edit here, a refresh, a new token, connecting it again), its bot follows, unless
  // its name is already made from the new one.
  assert.equal((await call(ana, "PATCH", `/api/apps/${pebbleApp.id}`, { name: "Pebble", description: "A pebble" })).status, 200);
  assert.equal(await named(ana, mochi), "pebble-2");
  assert.equal((await call(ana, "PATCH", `/api/apps/${pebbleApp.id}`, { name: "Rocky" })).status, 200);
  assert.equal(await named(ana, mochi), "rocky");
  pebbleApp.username = "Rocky Road";
  assert.equal((await call(ana, "POST", `/api/apps/${pebbleApp.id}/refresh`)).status, 200);
  assert.equal(await named(ana, mochi), "rocky-road");
  pebbleApp.username = "Dicey Bot";
  assert.equal((await call(ana, "PUT", `/api/apps/${pebbleApp.id}/token`, { token: pebbleApp.token })).status, 200);
  assert.equal(await named(ana, mochi), "dicey-bot-2");
  pebbleApp.username = "Stone Cold";
  assert.equal((await call(ana, "POST", "/api/apps", { token: pebbleApp.token })).status, 200);
  assert.equal(await named(ana, mochi), "stone-cold");
  assert.deepEqual(code(await call(ana, "POST", "/api/bots", { name: "stone-cold", description: "x" })), [409, "name_taken"]);
  // An app that runs no bot renames nothing.
  const spare = apps.add({ username: "Spare" });
  await call(ana, "POST", "/api/apps", { token: spare.token });
  assert.equal((await call(ana, "PATCH", `/api/apps/${spare.id}`, { name: "Pebble" })).status, 200);
  assert.equal(await named(ana, pebble), "pebble");

  // Back on Camel's app a bot keeps its name, unless that collides in one of its servers.
  assert.deepEqual(code(await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: null })), [409, "conflict"]);
  assert.equal((await call(ana, "GET", `/api/bots/${dice}`)).body.app.id, diceyApp.id);
  assert.equal((await call(bo, "PATCH", `/api/bots/${bosDicey}`, { name: "dice-2" })).status, 200);
  const back = await call(ana, "PUT", `/api/bots/${dice}/app`, { appId: null });
  assert.deepEqual([back.status, back.body.name, back.body.app], [200, "dicey-bot", null]);
  assert.equal((await call(ana, "PATCH", `/api/bots/${dice}`, { name: "dicey" })).body.name, "dicey");
});
