// A bot's own picture in Camel (migrations/072): its emoji on a colour, or an uploaded picture, through the web API and
// camel-builder's set_bot_profile: checked images, the public picture, a bot on Camel's app only, and removing its look
// in Discord takes its uploaded picture too. A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its
// API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault, PROFILE_LIMITS } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(200)]);
const uri = (bytes: Buffer, type = "image/png") => `data:${type};base64,${bytes.toString("base64")}`;

test("a bot's picture in Camel: its emoji's colour, an uploaded picture on Camel's app only, public by its hash, and gone with its look", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new V8Exec({ prespawn: 1 });
  const apps = new FakeApps();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
    // The shared app's own bot user and application, asked with its token.
    if (req.headers.authorization === "Bot bot-token" && req.path === "/users/@me") {
      return { body: { id: "500000000000000009", username: "camelBot", discriminator: "8972", global_name: null, avatar: "a1b2", banner: "c3d4", bot: true } };
    }
    if (req.headers.authorization === "Bot bot-token" && req.path === "/applications/@me") return { body: { id: APP, description: "The easiest way to build a Discord bot." } };
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds" && user) return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  const { pool } = await testDatabase();
  const db = pool();
  node = await createNode({
    node: "picture-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  const signIn = async (user: keyof typeof USERS) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  };
  const [ana, bo] = [await signIn("ana"), await signIn("bo")];
  const api = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };
  const listed = async (id: string) => ((await api(ana, "GET", "/api/bots")).body as Array<{ id: string; avatarEmoji: string; avatarColor: string | null; picture: string | null }>).find(bot => bot.id === id)!;

  // The shared app's own profile, behind a look's empty fields: public, from Discord, and kept (asked once).
  const camelAsked = () => discord.find("GET", "/users/@me").filter(req => req.headers.authorization === "Bot bot-token").length;
  const before = camelAsked();
  const camel = await fetch(`${base}/api/camel/profile`);
  assert.equal(camel.status, 200);
  assert.deepEqual(await camel.json(), {
    name: "camelBot", username: "camelBot", discriminator: "8972",
    avatarUrl: "https://cdn.discordapp.com/avatars/500000000000000009/a1b2.png?size=256", bannerUrl: "https://cdn.discordapp.com/banners/500000000000000009/c3d4.png?size=600",
    bio: "The easiest way to build a Discord bot.",
  });
  assert.equal((await (await fetch(`${base}/api/camel/profile`)).json()).name, "camelBot");
  assert.equal(camelAsked() - before, 1);

  // Made with an emoji on a colour, and an uploaded picture: the list has both, and the picture is public by its hash.
  const made = await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice", avatarEmoji: "🎲", avatarColor: "#9B59B6", picture: uri(PNG) });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const dice = made.body.id as string;
  assert.deepEqual([made.body.avatarEmoji, made.body.avatarColor], ["🎲", "#9b59b6"]);
  assert.match(made.body.picture, new RegExp(`^/bot-pictures/${dice}/[0-9a-f]{32}$`));
  const served = await fetch(`${base}${made.body.picture}`);
  assert.deepEqual([served.status, served.headers.get("content-type"), served.headers.get("cache-control")], [200, "image/png", "public, max-age=31536000, immutable"]);
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG);
  // An emoji only: no colour of its own, no picture.
  const plain = (await api(ana, "POST", "/api/bots", { name: "plain", description: "Says hi", avatarEmoji: "👋" })).body;
  assert.deepEqual([plain.avatarColor, plain.picture], [null, null]);

  // Checked as server profiles' images are, before anything is made; a colour is #rrggbb.
  const refused = async (method: string, path: string, json: unknown) => { const answer = await api(ana, method, path, json); return [answer.status, answer.body.error.code]; };
  assert.deepEqual(await refused("POST", "/api/bots", { name: "webp", description: "x", picture: `data:image/webp;base64,${randomBytes(30).toString("base64")}` }), [400, "invalid_image"]);
  assert.deepEqual(await refused("POST", "/api/bots", { name: "big", description: "x", picture: uri(Buffer.concat([PNG, Buffer.alloc(PROFILE_LIMITS.imageBytes)])) }), [413, "image_too_large"]);
  assert.deepEqual(await refused("PATCH", `/api/bots/${dice}`, { avatarColor: "purple" }), [400, "invalid_request"]);
  assert.deepEqual(await refused("PATCH", `/api/bots/${dice}`, { picture: uri(PNG).replace("image/png", "image/gif") }), [400, "invalid_image"]);
  assert.equal((await db.query("select count(*)::int as n from discord_bots where name = any($1)", [["webp", "big"]])).rows[0].n, 0);
  // Someone else's bot answers 404.
  assert.equal((await api(bo, "PATCH", `/api/bots/${dice}`, { picture: null })).status, 404);

  // Another picture: a new address (the old one is gone); its colour back to its emoji's own; then its emoji again.
  const changed = (await api(ana, "PATCH", `/api/bots/${dice}`, { picture: uri(JPEG, "image/jpeg"), avatarColor: null })).body;
  assert.notEqual(changed.picture, made.body.picture);
  assert.equal(changed.avatarColor, null);
  assert.equal((await fetch(`${base}${made.body.picture}`)).status, 404);
  assert.equal((await fetch(`${base}${changed.picture}`)).headers.get("content-type"), "image/jpeg");
  // Changing anything else leaves the picture.
  assert.equal((await api(ana, "PATCH", `/api/bots/${dice}`, { avatarEmoji: "🎯", avatarColor: "#c0392b" })).body.picture, changed.picture);
  assert.equal((await api(ana, "PATCH", `/api/bots/${dice}`, { picture: null })).body.picture, null);
  assert.deepEqual([(await listed(dice)).avatarEmoji, (await listed(dice)).avatarColor], ["🎯", "#c0392b"]);

  // Removing its look in Discord ("Use camel's look") takes its uploaded picture too: Camel shows its emoji again.
  assert.equal((await api(ana, "PATCH", `/api/bots/${dice}`, { picture: uri(PNG) })).status, 200);
  assert.equal((await api(ana, "PUT", `/api/bots/${dice}/profile`, { avatar: uri(PNG), bio: "Rolls dice." })).status, 200);
  // A look of its own doesn't change the picture in Camel.
  assert.match((await listed(dice)).picture!, /^\/bot-pictures\//);
  assert.equal((await api(ana, "DELETE", `/api/bots/${dice}/profile`)).status, 200);
  assert.equal((await listed(dice)).picture, null);

  // Under its own app, the app's picture is its picture: none to upload here.
  const own = apps.add({ username: "Pebble" });
  const app = (await api(ana, "POST", "/api/apps", { token: own.token })).body.id as string;
  assert.deepEqual(await refused("POST", "/api/bots", { appId: app, description: "Own app", picture: uri(PNG) }), [409, "own_app"]);
  const pebble = (await api(ana, "POST", "/api/bots", { appId: app, description: "Own app", avatarColor: "#16a085" })).body;
  assert.deepEqual([pebble.avatarColor, pebble.picture], ["#16a085", null]);
  assert.deepEqual(await refused("PATCH", `/api/bots/${pebble.id}`, { picture: uri(PNG) }), [409, "own_app"]);

  // camel-builder's set_bot_profile: its picture is the bot's in Camel too; "none" is its emoji again.
  const tools = `${publicUrl}/builder/mcp`;
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: (await api(ana, "POST", "/api/builder/session")).body.agentId as string };
  const call = async (name: string, args: Record<string, unknown>, options: { key?: string; approvedBy?: Record<string, unknown> } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}) } };
    const request = options.approvedBy
      ? new Request(tools, {
        method: "POST", body: JSON.stringify(message),
        headers: {
          "content-type": "application/json", accept: "application/json, text/event-stream",
          authorization: `Bearer ${await camelRun.runtime.token(identity, tools, { claims: { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } })}`,
        },
      })
      : await camelRun.runtime.request(tools, message, identity);
    const result = (await (await fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    const text = (result.content[0] as { text: string }).text;
    return result.isError ? text : JSON.parse(text);
  };
  await call("open_bot", { bot: "dice" });
  const draft = (await db.query("select draft_volume from app_bots where bot = $1", [dice])).rows[0].draft_volume as string;
  camelRun.volumes.get(draft)!.files.set("/face.png", { content: PNG, version: 1 });
  await call("set_bot_profile", { bot: dice, avatar: "/bot/face.png" }, { key: "s-1", approvedBy: { via: "api", from: USERS.ana.id } });
  const picture = (await listed(dice)).picture!;
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${picture}`)).arrayBuffer()), PNG);
  await call("set_bot_profile", { bot: dice, avatar: "none" }, { key: "s-2", approvedBy: { via: "api", from: USERS.ana.id } });
  assert.equal((await listed(dice)).picture, null);
});
