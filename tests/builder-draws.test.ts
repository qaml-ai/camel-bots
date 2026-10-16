// camel-builder draws a bot's picture or banner (draw_picture: a JPEG from camelRun's POST /v1/images, into its own
// workspace) and sets it: on the camel app with set_bot_profile, under the bot's own Discord app with set_app_pictures,
// each behind the person's approval. A drawing costs the person's day (charged beside the agent's spend limit, as it is
// drawn), at most DRAW_LIMITS.perTurn in one turn. A file over a look's 700 KB is refused in words the person can act on.
// A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CHAT_PATH, DRAW_LIMITS } from "../src/api/builder.ts";
import { imageEstimate } from "../src/app/ai.ts";
import { CamelRun, agentFilePath } from "../src/app/camelrun.ts";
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
  assert.deepEqual([...camelRun.definitions.values()].find(definition => definition.fields.name === "camel-builder")!.fields.builtins, ["ask_user", "web_search", "web_fetch"]);

  const tools = `${publicUrl}/builder/mcp`;
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: agentId };
  let keys = 0;
  /** A tool call in run `run` (its request id), approved by `approvedBy` when given. */
  const call = async (name: string, args: Record<string, unknown>, options: { run?: string; approvedBy?: Record<string, unknown>; key?: string; at?: string } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": options.key ?? `k-${++keys}` } } };
    const claims = { req: options.run ?? "run-1", ...(options.approvedBy ? { approval: { input: `in_${randomBytes(4).toString("hex")}`, by: options.approvedBy, at: Date.now() } } : {}) };
    const request = new Request(tools, {
      method: "POST", body: JSON.stringify(message),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(identity, tools, { claims })}` },
    });
    const result = (await (await fetch(`${options.at ?? base}/builder/mcp`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    if (result.resultType === "input_required") return { asked: true, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: false, value: result.isError ? text : JSON.parse(text) };
  };
  const ok = { approvedBy: { via: "api", from: USERS.ana.id } };

  // Today's limit, as the day's first message sets it (Builder.admit): $5, of which the turn has spent $0.25 so far.
  await db.query("update builder_agents set spend_day = (now() at time zone 'utc')::date, spend_agent = agent, spend_usd = 5, spend_before = 0 where owner = $1", [USERS.ana.id]);
  agent.spendLimit = { usd: 5, spent: 0.25 };
  const micro = (usd: number) => Math.round(usd * 1e6) / 1e6;
  /** What drawings and previews charged today (builder_preview_spend). */
  const owed = async () => micro(Number((await db.query("select usd from builder_preview_spend where owner = $1 and day = (now() at time zone 'utc')::date", [USERS.ana.id])).rows[0]?.usd ?? 0));
  /** The day's whole spend: earlier limits', the agent's counter, and what was charged beside it. */
  const day = async () => micro(Number((await db.query("select spend_before from builder_agents where owner = $1", [USERS.ana.id])).rows[0].spend_before) + agent.spendLimit!.spent + await owed());

  // A picture: camelRun draws a JPEG (asked for as one), written into the agent's workspace, at the path it answers.
  const drawn = (await call("draw_picture", { prompt: "A cheerful twenty-sided die, flat colours", kind: "picture" })).value;
  assert.deepEqual(camelRun.images.at(-1), { prompt: "A cheerful twenty-sided die, flat colours", format: "jpeg", quality: "medium", size: "1024x1024", subject: USERS.ana.id, context: { builder: "user", agent: agentId } });
  assert.match(drawn.path, /^\/workspace\/drawings\/[0-9a-f]{12}-picture\.jpg$/);
  assert.deepEqual([drawn.kind, drawn.drawnThisTurn, drawn.perTurn], ["picture", 1, DRAW_LIMITS.perTurn]);
  const file = camelRun.workspace(agentId).volume.files.get(drawn.path.slice("/workspace".length))!;
  assert.deepEqual([...file.content.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  // Its cost is the person's day's, charged as it was drawn, beside the agent's limit (which a drawing never changes);
  // the budget counts it as camel-builder's, not the previews'.
  assert.deepEqual(agent.spendLimit, { usd: 5, spent: 0.25 });
  assert.equal(await owed(), 0.0132);
  assert.equal(await day(), 0.2632);
  assert.deepEqual((await api("GET", "/api/builder/budget")).body, { dailyUsd: 5, spentUsd: 0.2632, previewsUsd: 0 });

  // A banner is wide, and drawn at low quality (Discord shows about 600×240 of it; medium comes close to 700 KB).
  const banner = (await call("draw_picture", { prompt: "Dice tumbling across a green table", kind: "banner" })).value;
  assert.deepEqual([camelRun.images.at(-1).size, camelRun.images.at(-1).quality, banner.quality], ["1536x1024", "low", "low"]);

  // The camel app: set_bot_profile takes the drawing as it is.
  const set = (await call("set_bot_profile", { bot: dice, avatar: drawn.path, banner: banner.path }, ok)).value;
  assert.equal(typeof set.profile?.avatarUrl, "string", JSON.stringify(set));
  assert.deepEqual(Buffer.from(await (await fetch(`${base}${set.profile.avatarUrl}`)).arrayBuffer()), file.content);

  // Its own app: set_app_pictures asks first, and only the person's own approval sets anything.
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: drawn.path })).asked, true);
  assert.match(String((await call("set_app_pictures", { bot: pebble, avatar: drawn.path }, { approvedBy: { via: "api", from: USERS.bo.id } })).value), /needs the person's own approval/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 0);
  assert.match(String((await call("set_app_pictures", { bot: "pebble", avatar: drawn.path }, ok)).value), /Pass the bot's id/);
  assert.match(String((await call("set_app_pictures", { bot: dice, avatar: drawn.path }, ok)).value), /dice runs on Camel's app, whose picture in Discord is camelBot's: set_bot_profile/);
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
  assert.equal((await call("set_bot_profile", { bot: dice, avatar: huge }, ok)).value, "Error: That picture is over 700 KB. Upload it in Settings → Picture instead: it's shrunk to fit there.");
  assert.equal((await call("set_bot_profile", { bot: dice, banner: huge }, ok)).value, "Error: That banner is over 700 KB. Upload it in Settings → Look in Discord instead: it's shrunk to fit there.");
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: huge }, ok)).value, "Error: That picture is over 700 KB. Upload it in Settings → Picture and banner instead: it's shrunk to fit there.");
  assert.equal((await call("set_app_pictures", { bot: pebble, banner: huge }, ok)).value, "Error: That banner is over 700 KB. Upload it in Settings → Picture and banner instead: it's shrunk to fit there.");
  // A drawing over it: drawn again at low; one drawn at low already (a banner), simpler, never "low" again.
  workspace.put("/drawings/big-picture.jpg", jpeg(LIMIT + 10));
  assert.equal((await call("set_bot_profile", { bot: dice, avatar: "/workspace/drawings/big-picture.jpg" }, ok)).value, "Error: This drawing is over 700 KB: draw it again with draw_picture and quality \"low\", which comes out smaller");
  workspace.put(banner.path.slice("/workspace".length), jpeg(LIMIT + 10));
  assert.equal((await call("set_bot_profile", { bot: dice, banner: banner.path }, ok)).value, "Error: This drawing is over 700 KB: draw a simpler one with draw_picture (fewer details come out smaller)");
  assert.match(String((await call("set_bot_profile", { bot: dice, avatar: "/workspace/uploads/r1/banner.webp" }, ok)).value), /a PNG, JPEG or GIF image/);
  assert.equal(discord.find("PATCH", "/users/@me").length, 2);

  // A new turn: the person's next message (as admit records it).
  const newTurn = async () => {
    await db.query("insert into builder_sends (owner, at) values ($1, now())", [USERS.ana.id]);
    await new Promise(resolve => setTimeout(resolve, 5));
  };
  const errors = console.error;
  const quietly = async <T>(work: () => Promise<T>) => { console.error = () => {}; try { return await work(); } finally { console.error = errors; } };
  // A second node on the same database: another process's Builder, whose calls race this one's.
  const other = await createNode({
    node: "draws-node-2", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderLimits: { dailyUsd: 5 } },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    serverProfilesTickMs: 3600_000,
  });
  after(() => other.crash().catch(() => {}));

  // At most DRAW_LIMITS.perTurn in one turn, asked for all at once (camelRun runs a step's calls together) through two
  // nodes: each claims its slot first, so 6 asked for draw 4, and the rest are told it has drawn enough. A run of the
  // turn resumed after a card is the same turn.
  await newTurn();
  let asked = camelRun.images.length;
  const six = await Promise.all(Array.from({ length: 6 }, (_, n) => call("draw_picture", { prompt: `Option ${n + 1}`, kind: "picture" }, { at: n % 2 ? other.url : base })));
  assert.equal(six.filter(answer => typeof answer.value?.path === "string").length, DRAW_LIMITS.perTurn, JSON.stringify(six));
  assert.deepEqual(six.filter(answer => typeof answer.value === "string").map(answer => answer.value), Array(2).fill("Error: That's 4 pictures in this turn, enough for now: show the person what you drew, and ask what to change before drawing more."));
  assert.equal(camelRun.images.length - asked, DRAW_LIMITS.perTurn);
  asked = camelRun.images.length;
  assert.match(String((await call("draw_picture", { prompt: "After the card", kind: "picture" }, { run: "resume_after-a-card" })).value), /^Error: That's 4 pictures in this turn/);
  assert.equal(camelRun.images.length, asked);

  // Drawings charged while the person's next message is admitted (which reads the counter and sets the limit again):
  // none is lost, nor the day's $1.00 before them. The day's whole spend is what it was, and what was drawn.
  await db.query("update builder_agents set spend_before = 0 where owner = $1", [USERS.ana.id]);
  await db.query("delete from builder_preview_spend where owner = $1", [USERS.ana.id]);
  agent.spendLimit = { usd: 5, spent: 1 };
  await newTurn();
  camelRun.delay((method, path) => /^\/v1\/agents\/[^/]+(\/configuration)?$/.test(path) ? 25 : 0);
  asked = camelRun.images.length;
  const send = () => api("POST", CHAT_PATH, { action: "send", text: "three options please", clientId: `client-${randomBytes(6).toString("hex")}` });
  const [admitted, ...drawings] = await Promise.all([
    new Promise(resolve => setTimeout(resolve, 10)).then(send),
    ...Array.from({ length: 3 }, (_, n) => call("draw_picture", { prompt: `Choice ${n + 1}`, kind: "picture" }, { at: n % 2 ? other.url : base })),
  ]);
  camelRun.delay(() => 0);
  assert.equal(admitted.status, 200, JSON.stringify(admitted.body));
  const drawnNow = camelRun.images.length - asked;
  assert.ok(drawnNow >= 1 && drawings.filter(answer => typeof answer.value?.path === "string").length === drawnNow, JSON.stringify(drawings));
  assert.equal(await day(), micro(1 + drawnNow * 0.0132));
  // The next message sets the limit again from what is left, drawings included, counting on from the $1.00.
  assert.equal((await send()).status, 200);
  assert.equal(Number((await db.query("select spend_before from builder_agents where owner = $1", [USERS.ana.id])).rows[0].spend_before), 1);
  assert.deepEqual(agent.spendLimit, { usd: micro(4 - drawnNow * 0.0132), spent: 0 });
  assert.equal(await day(), micro(1 + drawnNow * 0.0132));

  // The same call again (camelRun's retry after a dropped connection): what it drew, never drawn or charged twice.
  await newTurn();
  asked = camelRun.images.length;
  const charged = await day();
  const [first, again] = await Promise.all([call("draw_picture", { prompt: "Once", kind: "picture" }, { key: "same-call" }), call("draw_picture", { prompt: "Once", kind: "picture" }, { key: "same-call", at: other.url })]);
  assert.deepEqual(again.value, first.value);
  assert.deepEqual((await call("draw_picture", { prompt: "Once", kind: "picture" }, { key: "same-call" })).value, first.value);
  assert.equal(camelRun.images.length - asked, 1);
  assert.equal(micro(await day() - charged), 0.0132);

  // The same call again between the charge and the save (drawn and charged, the workspace not yet written): it waits
  // for the first's answer, as while it draws, never "not saved" while the picture is still being saved.
  await newTurn();
  asked = camelRun.images.length;
  const saving = camelRun.hold("PUT", /^\/v1\/volumes\/vol_[0-9a-f]+\/files\/drawings\//);
  const held = call("draw_picture", { prompt: "Held", kind: "picture" }, { key: "held-save" });
  await saving.arrived;
  assert.equal((await db.query("select result->>'saving' as saving from builder_calls where key = $1", [`${agentId}:held-save`])).rows[0].saving, "true");
  const looked = camelRun.calls.length;
  let retried: Awaited<typeof held> | undefined;
  const retry = call("draw_picture", { prompt: "Held", kind: "picture" }, { key: "held-save", at: other.url }).then(answer => retried = answer);
  // It looks at least twice (reading camelRun's counter each time) and answers nothing meanwhile.
  const counterReads = () => camelRun.calls.slice(looked).filter(entry => entry.method === "GET" && entry.path === `/v1/agents/${agentId}`).length;
  while (!retried && counterReads() < 2) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(retried, undefined, JSON.stringify(retried));
  saving.release();
  const [heldAnswer] = await Promise.all([held, retry]);
  assert.equal(typeof heldAnswer.value.path, "string", JSON.stringify(heldAnswer));
  assert.deepEqual(retried!.value, heldAnswer.value);
  assert.equal(camelRun.images.length - asked, 1);

  // Billed, then not saved (the workspace refused it): charged, and it keeps its slot: the same call answers the same,
  // never drawing (and billing) again.
  await newTurn();
  asked = camelRun.images.length;
  const before = await owed();
  camelRun.fail("PUT", /^\/v1\/volumes\/vol_[0-9a-f]+\/files\/drawings\//, 500);
  const unsaved = await quietly(() => call("draw_picture", { prompt: "Unlucky", kind: "picture" }, { key: "unsaved" }));
  assert.equal(unsaved.value, "Error: That picture was drawn but not saved: draw it again.");
  assert.equal(micro(await owed() - before), 0.0132);
  assert.equal((await call("draw_picture", { prompt: "Unlucky", kind: "picture" }, { key: "unsaved" })).value, "Error: That picture was drawn but not saved: draw it again.");
  assert.equal(camelRun.images.length - asked, 1);
  for (let n = 1; n < DRAW_LIMITS.perTurn; n++) await call("draw_picture", { prompt: `Then ${n}`, kind: "picture" });
  assert.match(String((await call("draw_picture", { prompt: "One too many", kind: "picture" })).value), /^Error: That's 4 pictures in this turn/);

  // A claim left by a process that died while it drew: the same call waits for it, then, once it's stale (past
  // DRAW_LIMITS.staleMs), takes it over and draws.
  await newTurn();
  await db.query(`insert into builder_calls (key, owner, tool, claim, created_at) values ($1, $2, 'draw_picture', 'dead', now() - make_interval(secs => $3))`, [`${agentId}:stale-call`, USERS.ana.id, DRAW_LIMITS.staleMs / 1000 + 1]);
  asked = camelRun.images.length;
  assert.equal(typeof (await call("draw_picture", { prompt: "Taken over", kind: "picture" }, { key: "stale-call" })).value.path, "string");
  assert.equal(camelRun.images.length - asked, 1);
  // One that died once its drawing was charged, before it was saved: once stale, the same call answers as not saved,
  // never drawing (and charging) again.
  const unsavedAnswer = { billed: true, costUsd: 0.0132, day: new Date().toISOString().slice(0, 10), error: "That picture was drawn but not saved: draw it again.", saving: true };
  await db.query(`insert into builder_calls (key, owner, tool, claim, result, created_at) values ($1, $2, 'draw_picture', 'dead', $3, now() - make_interval(secs => $4))`, [`${agentId}:died-saving`, USERS.ana.id, JSON.stringify(unsavedAnswer), DRAW_LIMITS.staleMs / 1000 + 1]);
  asked = camelRun.images.length;
  const owedBefore = await owed();
  assert.equal((await call("draw_picture", { prompt: "Died saving", kind: "picture" }, { key: "died-saving" })).value, "Error: That picture was drawn but not saved: draw it again.");
  assert.deepEqual([camelRun.images.length - asked, await owed()], [0, owedBefore]);

  // The day's budget: what's left, less the drawings under way, pays for each; asked for together, no more are drawn.
  await newTurn();
  const estimate = imageEstimate({ prompt: "Budget 1", quality: "medium" });
  await db.query("delete from builder_preview_spend where owner = $1", [USERS.ana.id]);
  await db.query("update builder_agents set spend_before = $2 where owner = $1", [USERS.ana.id, 5 - 2.5 * estimate]);
  agent.spendLimit = { usd: 2.5 * estimate, spent: 0 };
  asked = camelRun.images.length;
  const tight = await Promise.all(Array.from({ length: 4 }, (_, n) => call("draw_picture", { prompt: `Budget ${n + 1}`, kind: "picture" }, { at: n % 2 ? other.url : base })));
  assert.equal(camelRun.images.length - asked, 2, JSON.stringify(tight));
  assert.match(String(tight.find(answer => typeof answer.value === "string")!.value), /^Error: camel-builder's own daily limit \(\$5, separate from your bots' AI budget\) is used up\. It resets in (about an hour|\d+ hours)\. No more pictures until then\./);
  await db.query("update builder_agents set spend_before = 0 where owner = $1", [USERS.ana.id]);

  // camelRun's refusal names its categories, never the prompt; out of credit (402), drawing isn't available. Neither
  // was billed: neither keeps a slot.
  await newTurn();
  await quietly(async () => {
    camelRun.settings.imageReply = () => [400, { type: "error", error: "OpenAI's safety system refused this request (violence)", code: "IMAGE_REFUSED" }];
    assert.match(String((await call("draw_picture", { prompt: "Something nasty", kind: "picture" })).value), /^Error: The picture was refused: .*violence.*Draw something else\./);
    camelRun.settings.imageReply = () => [402, { error: "Your prepaid credit ran out", code: "credit" }];
    assert.equal((await call("draw_picture", { prompt: "No credit", kind: "picture" })).value, "Error: Drawing pictures isn't available right now.");
    camelRun.settings.imageReply = undefined;
    for (let n = 0; n < DRAW_LIMITS.perTurn; n++) assert.equal(typeof (await call("draw_picture", { prompt: `Slot ${n}`, kind: "picture" })).value.path, "string");
  }).finally(() => { camelRun.settings.imageReply = undefined; });

  // A message that sets the limit again (drawings were charged beside it), whose answer from camelRun comes after the
  // deadline though camelRun set it: the agent is read back, and the $1.25 its limit had counted is kept.
  await db.query("update builder_agents set spend_before = 0 where owner = $1", [USERS.ana.id]);
  await db.query("delete from builder_preview_spend where owner = $1", [USERS.ana.id]);
  await db.query("insert into builder_preview_spend (owner, day, usd) values ($1, (now() at time zone 'utc')::date, 0.0132)", [USERS.ana.id]);
  agent.spendLimit = { usd: 5, spent: 1.25 };
  assert.equal(await day(), 1.2632);
  camelRun.delayAnswer((method, path) => method === "PATCH" && /\/configuration$/.test(path) ? 11_000 : 0);
  const late = await quietly(() => send()).finally(() => camelRun.delayAnswer(() => 0));
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.deepEqual(agent.spendLimit, { usd: 3.7368, spent: 0 });
  assert.equal(await day(), 1.2632);

  // A file path from the model is asked for only under /workspace or /bot, with no "." or ".." segment.
  for (const path of ["/workspace/../../v1/volumes/vol_x/files/a.png", "/workspace/./a.png", "/etc/passwd", "/workspace", "/workspace//a.png"]) assert.equal(agentFilePath(path), null, path);
  assert.equal(agentFilePath("/workspace/drawings/a1-picture.jpg"), "/workspace/drawings/a1-picture.jpg");
  const calls = camelRun.calls.length;
  const runtime = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
  await assert.rejects(runtime.download(agentId, { path: "/workspace/../../v1/volumes/vol_x/files/a.png" }, LIMIT), /not a file of the agent's/);
  assert.equal(camelRun.calls.length, calls);
});
