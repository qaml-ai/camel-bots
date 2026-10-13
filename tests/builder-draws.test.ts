// camel-builder draws a bot's picture or banner (draw_picture: a JPEG from camelRun's POST /v1/images, into its own
// workspace) and sets it: on the camel app with set_bot_profile, under the bot's own Discord app with set_app_pictures,
// each behind the person's approval. A drawing costs the person's day (the agent's spend limit is set again to what is
// left), at most DRAW_LIMITS.perRun in one run. A file over a look's 700 KB is refused in words the person can act on.
// A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { DRAW_LIMITS } from "../src/api/builder.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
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
const LIMIT = 700 * 1024;
const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(bytes)]);
const fromDataUri = (uri: string) => Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64");

test("camel-builder draws a bot's look with draw_picture (a JPEG, its cost on the person's day, a few a turn) and sets it with set_bot_profile or, under its own app, set_app_pictures (approved)", { skip, timeout: 120_000 }, async () => {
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
    node: "draws-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderLimits: { dailyUsd: 5 } },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  const signIn = async (user: keyof typeof USERS) => {
    const state = new URL((await fetch(`${base}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
    return (await fetch(`${base}/auth/discord/callback?code=${user}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0]!;
  };
  const ana = await signIn("ana");
  const api = async (method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { cookie: ana, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: response.status === 204 ? null : await response.json() };
  };

  const dice = (await api("POST", "/api/bots", { name: "dice", description: "Rolls dice", avatarEmoji: "🎲" })).body.id as string;
  const own = apps.add({ username: "Pebble" });
  const appId = (await api("POST", "/api/apps", { token: own.token })).body.id as string;
  const pebble = (await api("POST", "/api/bots", { appId, description: "Own app" })).body.id as string;
  const agentId = (await api("POST", "/api/builder/session")).body.agentId as string;
  const agent = camelRun.agent(agentId)!;
  // Not camelRun's generate_image: its own tool draws.
  assert.deepEqual([...camelRun.definitions.values()].find(definition => definition.fields.name === "camel-builder")!.fields.builtins, ["ask_user"]);

  const tools = `${publicUrl}/builder/mcp`;
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: agentId };
  let keys = 0;
  /** A tool call in run `run` (its request id), approved by `approvedBy` when given. */
  const call = async (name: string, args: Record<string, unknown>, options: { run?: string; approvedBy?: Record<string, unknown> } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": `k-${++keys}` } } };
    const claims = { req: options.run ?? "run-1", ...(options.approvedBy ? { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } : {}) };
    const request = new Request(tools, {
      method: "POST", body: JSON.stringify(message),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(identity, tools, { claims })}` },
    });
    const result = (await (await fetch(`${base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    if (result.resultType === "input_required") return { asked: true, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: false, value: result.isError ? text : JSON.parse(text) };
  };
  const ok = { approvedBy: { via: "api", from: USERS.ana.id } };

  // Today's limit, as the day's first message sets it (Builder.admit): $5, of which the turn has spent $0.25 so far.
  await db.query("update builder_agents set spend_day = (now() at time zone 'utc')::date, spend_agent = agent, spend_usd = 5, spend_before = 0 where owner = $1", [USERS.ana.id]);
  agent.spendLimit = { usd: 5, spent: 0.25 };

  // A picture: camelRun draws a JPEG (asked for as one), written into the agent's workspace, at the path it answers.
  const drawn = (await call("draw_picture", { prompt: "A cheerful twenty-sided die, flat colours", kind: "picture" })).value;
  assert.deepEqual(camelRun.images.at(-1), { prompt: "A cheerful twenty-sided die, flat colours", format: "jpeg", quality: "medium", size: "1024x1024", subject: USERS.ana.id, context: { builder: "user", agent: agentId } });
  assert.match(drawn.path, /^\/workspace\/drawings\/[0-9a-f]{12}-picture\.jpg$/);
  assert.deepEqual([drawn.kind, drawn.drawnThisTurn, drawn.perTurn], ["picture", 1, DRAW_LIMITS.perRun]);
  const file = camelRun.workspace(agentId).volume.files.get(drawn.path.slice("/workspace".length))!;
  assert.deepEqual([...file.content.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  // Its cost is the person's day's: the limit counts on from what is left, and the day's spend says so.
  assert.deepEqual(agent.spendLimit, { usd: 4.7368, spent: 0 });
  assert.equal(Number((await db.query("select spend_before from builder_agents where owner = $1", [USERS.ana.id])).rows[0].spend_before), 0.2632);
  assert.equal((await api("GET", "/api/builder/budget")).body.spentUsd, 0.2632);

  // A banner is wide.
  const banner = (await call("draw_picture", { prompt: "Dice tumbling across a green table", kind: "banner" })).value;
  assert.equal(camelRun.images.at(-1).size, "1536x1024");

  // The camel app: set_bot_profile takes the drawing as it is.
  const set = (await call("set_bot_profile", { bot: dice, avatar: drawn.path, banner: banner.path }, ok)).value;
  assert.equal(typeof set.profile?.avatarUrl, "string", JSON.stringify(set));
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${set.profile.avatarUrl}`)).arrayBuffer()), file.content);

  // Its own app: set_app_pictures asks first, and only the person's own approval sets anything.
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: drawn.path })).asked, true);
  assert.match(String((await call("set_app_pictures", { bot: pebble, avatar: drawn.path }, { approvedBy: { via: "api", from: USERS.bo.id } })).value), /needs the person's own approval/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 0);
  assert.match(String((await call("set_app_pictures", { bot: "pebble", avatar: drawn.path }, ok)).value), /Pass the bot's id/);
  assert.match(String((await call("set_app_pictures", { bot: dice, avatar: drawn.path }, ok)).value), /dice runs on the camel app, whose picture is camel's own: set_bot_profile/);
  assert.match(String((await call("set_app_pictures", { bot: pebble }, ok)).value), /Nothing to change: pass avatar or banner/);
  const changed = (await call("set_app_pictures", { bot: pebble, avatar: drawn.path, banner: banner.path }, ok)).value;
  assert.deepEqual([changed.bot, changed.changed, typeof changed.app.avatarUrl, typeof changed.app.bannerUrl], [{ id: pebble, name: "pebble" }, ["avatar", "banner"], "string", "string"]);
  const [patch] = discord.find("PATCH", "/users/@me");
  assert.equal(patch!.headers.authorization, `Bot ${own.token}`);
  assert.match(patch!.body.avatar, /^data:image\/jpeg;base64,/);
  assert.ok(fromDataUri(patch!.body.avatar).equals(file.content));
  // By the app's id too; a WebP the person attached is taken as it is; "none" removes one.
  const workspace = camelRun.workspace(agentId);
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), randomBytes(100)]);
  workspace.put("/uploads/r1/banner.webp", webp);
  assert.deepEqual((await call("set_app_pictures", { app: appId, banner: "/workspace/uploads/r1/banner.webp", avatar: "none" }, ok)).value.changed, ["avatar", "banner"]);
  const second = discord.find("PATCH", "/users/@me")[1]!.body;
  assert.deepEqual([second.avatar, fromDataUri(second.banner).equals(webp)], [null, true]);

  // Over 700 KB: refused before Discord is asked, in words that say what to do (never "use a PNG").
  workspace.put("/uploads/r1/huge.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(LIMIT + 10)]));
  const huge = "/workspace/uploads/r1/huge.png";
  assert.equal((await call("set_bot_profile", { bot: dice, avatar: huge }, ok)).value, "Error: That picture is over 700 KB. Upload it in Settings → Look in Discord instead: it's shrunk to fit there.");
  assert.equal((await call("set_bot_profile", { bot: dice, banner: huge }, ok)).value, "Error: That banner is over 700 KB. Upload it in Settings → Look in Discord instead: it's shrunk to fit there.");
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: huge }, ok)).value, "Error: That picture is over 700 KB. Upload it in Settings → Picture instead: it's shrunk to fit there.");
  assert.equal((await call("set_app_pictures", { bot: pebble, banner: huge }, ok)).value, "Error: That banner is over 700 KB, the most Discord takes here. Send a smaller one.");
  workspace.put("/drawings/big-picture.jpg", jpeg(LIMIT + 10));
  assert.match(String((await call("set_bot_profile", { bot: dice, avatar: "/workspace/drawings/big-picture.jpg" }, ok)).value), /^Error: This drawing is over 700 KB: draw it again/);
  assert.match(String((await call("set_bot_profile", { bot: dice, avatar: "/workspace/uploads/r1/banner.webp" }, ok)).value), /a PNG, JPEG or GIF image/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 2);

  // At most DRAW_LIMITS.perRun in one run: then it says it has drawn enough, and camelRun draws nothing more.
  for (let n = 3; n <= DRAW_LIMITS.perRun; n++) await call("draw_picture", { prompt: `Try ${n}`, kind: "picture" });
  const asked = camelRun.images.length;
  assert.match(String((await call("draw_picture", { prompt: "One more", kind: "picture" })).value), /^Error: That's 4 pictures in this turn, enough for now/);
  assert.equal(camelRun.images.length, asked);
  // A new run draws again.
  assert.equal(typeof (await call("draw_picture", { prompt: "Next turn", kind: "picture" }, { run: "run-2" })).value.path, "string");

  // The day's budget used: nothing is drawn.
  await db.query("update builder_agents set spend_before = 4.995 where owner = $1", [USERS.ana.id]);
  agent.spendLimit = { usd: 0.005, spent: 0 };
  const before = camelRun.images.length;
  assert.match(String((await call("draw_picture", { prompt: "Too late", kind: "picture" }, { run: "run-3" })).value), /^Error: You've used today's camel-builder budget \(\$5\)\. It resets at midnight UTC\. No more pictures until then\./);
  assert.equal(camelRun.images.length, before);

  // camelRun's refusal names its categories, never the prompt.
  await db.query("update builder_agents set spend_before = 0 where owner = $1", [USERS.ana.id]);
  camelRun.settings.imageReply = () => [400, { type: "error", error: "OpenAI's safety system refused this request (violence)", code: "IMAGE_REFUSED" }];
  const errors = console.error;
  console.error = () => {};
  try { assert.match(String((await call("draw_picture", { prompt: "Something nasty", kind: "picture" }, { run: "run-4" })).value), /^Error: The picture was refused: .*violence.*Draw something else\./); }
  finally { console.error = errors; camelRun.settings.imageReply = undefined; }
});
