// The web API (src/api) on a real node: Postgres, v8-exec and SQLite, with Discord faked at its HTTP boundary (OAuth,
// the user's and the app's REST calls) and camelRun faked at its HTTP API and its identity tokens (testRuntime).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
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

/** camelRun's agent API as the SDK calls it, recording what it was asked. */
async function fakeCamelRun() {
  const calls: Array<{ method: string; path: string; body: any; headers: IncomingMessage["headers"] }> = [];
  const agents = new Map<string, { id: string; body: any }>();
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : null;
    calls.push({ method: req.method!, path: req.url!, body, headers: req.headers });
    const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const path = req.url!.split("?")[0];
    if (path === "/v1/me") return send(200, { tenant: "test", via: "key", defaultModel: "anthropic/claude-sonnet-5" });
    if (req.method === "POST" && path === "/v1/definitions") return send(200, { id: "def_builder", revision: 1, createdAt: 0, updatedAt: 0, ...body });
    if (req.method === "POST" && path === "/v1/agents") {
      const key = String(req.headers["idempotency-key"]);
      const agent = agents.get(key) ?? { id: `client_${createHash("sha1").update(key).digest("hex")}`, body };
      agent.body = body;
      agents.set(key, agent);
      return send(200, { id: agent.id, token: `agent-token-${agent.id}`, expiresAt: null });
    }
    const browser = /^\/v1\/agents\/([^/]+)\/browser-tokens$/.exec(path);
    if (req.method === "POST" && browser) return send(200, { token: `browser-${browser[1]}`, expiresAt: Date.now() + 900_000, agentId: browser[1], url: "http://camelrun.test" });
    send(404, { error: { code: "not_found", message: `fake camelRun has no ${req.method} ${path}` } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { calls, agents, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }) };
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
  assert.equal(definition.fileTools, false);
  assert.match(definition.systemPrompt, /You build Discord bots for camel-bots/);
  assert.match(definition.systemPrompt, /Every table needs a `PRIMARY KEY`/);
  assert.equal((await call(ana, "POST", "/api/bots", { name: "Bad Name!", description: "x" })).status, 400);
  // The template bundles and typechecks against the bot SDK.
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "hello", description: "Say hello" }] }, problems: [] });

  // Nobody else sees or touches it: every route answers 404, as for a bot that does not exist.
  assert.deepEqual((await call(bo, "GET", "/api/bots")).body, []);
  for (const [method, path, json] of [
    ["GET", `/api/bots/${bot.id}`], ["PATCH", `/api/bots/${bot.id}`, { paused: true }], ["DELETE", `/api/bots/${bot.id}`],
    ["GET", `/api/bots/${bot.id}/files`], ["GET", `/api/bots/${bot.id}/files/bot.ts`], ["PUT", `/api/bots/${bot.id}/files/x.ts`, { content: "" }],
    ["POST", `/api/bots/${bot.id}/check`], ["POST", `/api/bots/${bot.id}/preview`, { kind: "message", content: "hi" }], ["DELETE", `/api/bots/${bot.id}/preview`],
    ["GET", `/api/bots/${bot.id}/versions`], ["POST", `/api/bots/${bot.id}/release`, {}], ["POST", `/api/bots/${bot.id}/rollback`, { version: 1 }],
    ["GET", `/api/bots/${bot.id}/install`], ["POST", `/api/bots/${bot.id}/bindings`, { guildId: OTHER_GUILD, channelId: CHANNEL }],
    ["GET", `/api/bots/${bot.id}/events`], ["GET", `/api/bots/${bot.id}/logs`], ["GET", `/api/bots/${bot.id}/export`], ["POST", `/api/bots/${bot.id}/builder/session`],
  ] as Array<[string, string, unknown?]>) {
    const answer = await call(bo, method, path, json);
    assert.equal(answer.status, 404, `${method} ${path}`);
  }

  // Drafts: write a counter, check it.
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
  assert.equal((await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source })).status, 200);
  assert.equal((await call(ana, "PUT", `/api/bots/${bot.id}/files/../x.ts`, { content: "" })).status, 404);
  assert.equal((await call(ana, "PUT", `/api/bots/${bot.id}/files/a%2F..%2Fb.ts`, { content: "" })).status, 400);
  assert.deepEqual((await call(ana, "POST", `/api/bots/${bot.id}/check`)).body, { ok: true, manifest: { commands: [{ name: "add", description: "Add one" }] }, problems: [] });
  // Untyped handlers still bundle; their type errors are reported with file and line.
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source.replace("} satisfies Bot;", "};") });
  const untyped = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.equal(untyped.ok, false);
  assert.deepEqual(untyped.manifest, { commands: [{ name: "add", description: "Add one" }] });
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
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source });
  await call(ana, "PUT", `/api/bots/${bot.id}/files/broken.ts`, { content: "export const x = (;" });
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: `import "./broken";\n${source}` });
  const broken = (await call(ana, "POST", `/api/bots/${bot.id}/check`)).body;
  assert.equal(broken.ok, false);
  assert.equal(broken.problems[0].file, "broken.ts");
  assert.equal(broken.problems[0].line, 1);
  await call(ana, "DELETE", `/api/bots/${bot.id}/files/broken.ts`);
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source });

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
  const released = await call(ana, "POST", `/api/bots/${bot.id}/release`, {});
  assert.deepEqual(released.body, { version: 1, createdAt: released.body.createdAt, released: true, manifest: { commands: ["add"], schedules: [] } });
  const afterRelease = (await call(ana, "GET", `/api/bots/${bot.id}`)).body;
  assert.deepEqual([afterRelease.status, afterRelease.draftChanged, afterRelease.lastActivityAt], ["live", false, null]);
  // Notes are not part of a release; code is.
  await call(ana, "PUT", `/api/bots/${bot.id}/files/NOTES.md`, { content: "ideas" });
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: `${source}\n// later` });
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, true);
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source });
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await call(ana, "DELETE", `/api/bots/${bot.id}/files/NOTES.md`);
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
  await call(ana, "PUT", `/api/bots/${bot.id}/files/bot.ts`, { content: source.replace(`"add", description: "Add one"`, `"add", description: "Add one" }, { name: "show", description: "Show"`) });
  // The draft's hash agrees with Postgres's however its text is spelled (bytes, not UTF-16 units).
  await call(ana, "PUT", `/api/bots/${bot.id}/files/lib/unicode.ts`, { content: "export const party = \"🎉 é ü 中\";" });
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/release`, {})).body.version, 2);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.draftChanged, false);
  await call(ana, "DELETE", `/api/bots/${bot.id}/files/lib/unicode.ts`);
  assert.deepEqual((await call(ana, "GET", `/api/bots/${bot.id}/versions`)).body.map((entry: { version: number; released: boolean; manifest: unknown }) => [entry.version, entry.released, entry.manifest]),
    [[2, true, { commands: ["add", "show"], schedules: [] }], [1, false, { commands: ["add"], schedules: [] }]]);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/rollback`, { version: 1 })).body.released, true);
  assert.equal((await call(ana, "GET", `/api/bots/${bot.id}`)).body.releasedVersion, 1);
  assert.equal((await call(ana, "POST", `/api/bots/${bot.id}/rollback`, { version: 9 })).status, 404);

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
  const tools = `${publicUrl}/builder/mcp`;
  const mcp = (request: Request) => fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit);
  const tool = async (name: string, args: Record<string, unknown>, identity = { subject: USERS.ana.id, context: { bot: bot.id }, agent: agent.id }) => {
    const result = await runtime.callTool(mcp, tools, name, args, identity);
    const text = (result.content[0] as { text: string }).text;
    return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
  };
  const draft = (await call(ana, "GET", `/api/bots/${bot.id}/files/bot.ts`)).body.content;
  assert.deepEqual((await tool("list_files", {})).value, [{ path: "bot.ts", size: Buffer.byteLength(draft) }]);
  assert.deepEqual((await tool("write_file", { path: "lib/words.ts", content: "export const word = 'hi';" })).value, { path: "lib/words.ts", size: 25 });
  assert.equal((await tool("read_file", { path: "lib/words.ts" })).value, "export const word = 'hi';");
  assert.equal((await tool("check", {})).value.ok, true);
  const previewed = (await tool("preview", { kind: "command", command: "add" })).value;
  assert.equal(previewed.actions[0].message.content, "count 2");
  assert.equal((await tool("logs", {})).value.events.length, 4);
  // Another user's agent, or another bot: refused.
  assert.match((await tool("list_files", {}, { subject: USERS.bo.id, context: { bot: bot.id }, agent: `client_${"0".repeat(40)}` })).value, /no longer belongs/);
  assert.match((await tool("list_files", {}, { subject: USERS.ana.id, context: { bot: "bnope" }, agent: agent.id })).value, /no longer belongs/);
  // A token for another tenant is not accepted at all.
  const foreign = await runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_files", arguments: {} } }, { subject: USERS.ana.id, context: { bot: bot.id }, tenant: "someone-else" });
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
  // Its live and preview databases went with it.
  assert.deepEqual(await stores(), []);
  assert.equal((await db.query("select count(*)::int as n from bot_log where bot like $1", [`${bot.id}%`])).rows[0].n, 0);
  assert.equal((await call(ana, "POST", "/auth/logout")).status, 204);
  assert.equal((await call(ana, "GET", "/api/me")).status, 401);
});
