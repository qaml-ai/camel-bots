// camel-builder draws a bot's picture or banner (draw_picture: a JPEG from camelRun's POST /v1/images, into its own
// workspace) and sets it: on the camel app with set_bot_profile, under the bot's own Discord app with set_app_pictures,
// each behind the person's approval. A drawing costs the person's day (camelRun's "builder" bucket, recorded as it is
// drawn), at most DRAW_LIMITS.perTurn in one turn. A file over a look's 700 KB is refused in words the person can act on.
// A real node on Postgres, Discord faked at its HTTP boundary, camelRun at its API (tests/camelrun.ts).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { DRAW_LIMITS } from "../src/api/builder.ts";
import { CamelRun, agentFilePath } from "../src/app/camelrun.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { relayedApproval } from "./builder-approvals-fixture.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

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
  const v8 = new LocalWorkerdExec();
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
    node: "draws-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, builderLimits: { dailyUsd: 5 } },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
    serverProfilesTickMs: 3600_000,
  });
  const base = node.url;
  const signIn = (user: keyof typeof USERS) => signInAt(base, user);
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
  // Not camelRun's generate_image: its own tool draws.
  assert.deepEqual([...camelRun.definitions.values()].find(definition => definition.fields.name === "camel-builder")!.fields.builtins, ["files", "human", "web_search", "web_fetch"]);

  const tools = `${publicUrl}/builder/mcp/v2`;
  const identity = { subject: USERS.ana.id, context: { builder: "user" }, agent: agentId };
  let keys = 0;
  /** A tool call in run `run` (its request id), approved by `approvedBy` when given. */
  const call = async (name: string, args: Record<string, unknown>, options: { run?: string; approvedBy?: Record<string, unknown>; key?: string; at?: string } = {}) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": options.key ?? `k-${++keys}` } } };
    const claims = { req: options.run ?? "run-1", ...(options.approvedBy ? { approval: { input: await relayedApproval(db, (options.approvedBy as { id?: string; from?: string }).id ?? (options.approvedBy as { from?: string }).from), by: { id: (options.approvedBy as { id?: string; from?: string }).id ?? (options.approvedBy as { from?: string }).from }, at: Date.now() } } : {}) };
    const request = new Request(tools, {
      method: "POST", body: JSON.stringify(message),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(identity, tools, { claims })}` },
    });
    const result = (await (await fetch(`${options.at ?? base}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
    if (result.resultType === "input_required") return { asked: true, value: null as any };
    const text = (result.content[0] as { text: string }).text;
    return { asked: false, value: result.isError ? text : JSON.parse(text) };
  };
  const ok = { approvedBy: { via: "api", from: USERS.ana.id } };

  // Today's day, as local credits count it (the person's "builder" bucket): $5, of which the turn has
  // spent $0.25 so far.
  const micro = (usd: number) => Math.round(usd * 1e6) / 1e6;
  const setBuilderMicro = async (val: number) => {
    const today = new Date().toISOString().slice(0, 10);
    await db.query(`insert into end_user_days (tenant, end_user, day, bucket, allowance_spent, paid_spent, written_off)
      values ($1, $2, $3::date, 'builder', $4, 0, 0)
      on conflict (tenant, end_user, day, bucket) do update set allowance_spent = $4, paid_spent = 0, written_off = 0`,
      [node.credits.local.tenant, USERS.ana.id, today, val]);
    camelRun.endUser(USERS.ana.id).spent.builder = val;
  };
  await setBuilderMicro(250_000);
  /** What drawings and previews charged today (builder_preview_spend, the dashboard's record of them). */
  const owed = async () => micro(Number((await db.query("select usd from builder_preview_spend where owner = $1 and day = (now() at time zone 'utc')::date", [USERS.ana.id])).rows[0]?.usd ?? 0));
  /** The day's whole spend: local credits' count of the bucket. */
  const day = async () => {
    const view = await node.credits.get(USERS.ana.id, ["builder"]);
    const b = view.today.buckets.find(entry => entry.bucket === "builder");
    return micro(((b?.allowanceSpent ?? 0) + (b?.paidSpent ?? 0)) / 1e6);
  };

  // A picture: camelRun draws a JPEG (asked for as one), written into the agent's workspace, at the path it answers.
  const drawn = (await call("draw_picture", { prompt: "A cheerful twenty-sided die, flat colours", kind: "picture" })).value;
  assert.deepEqual(camelRun.images.at(-1), { prompt: "A cheerful twenty-sided die, flat colours", quality: "medium", size: "1024x1024" });
  assert.match(drawn.path, /^\/workspace\/drawings\/[0-9a-f]{8}-[0-9a-f]{12}-picture\.(jpg|png)$/);
  assert.deepEqual([drawn.kind, drawn.drawnThisTurn, drawn.perTurn], ["picture", 1, DRAW_LIMITS.perTurn]);
  const file = camelRun.workspace(agentId).volume.files.get(drawn.path.slice("/workspace".length))!;
  assert.ok(file.content[0] === 0x89 || file.content[0] === 0xff);
  // Its cost is the person's day's (camelRun charged the bucket), and recorded as it was drawn; the budget counts it as
  // camel-builder's, not the previews'.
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
  assert.match(patch!.body.avatar, /^data:image\/(jpeg|png);base64,/);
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
  assert.equal((await call("set_bot_profile", { bot: dice, avatar: huge }, ok)).value, `Error: That picture is over 700 KB. Upload it in [Picture](${publicUrl}/bots/${dice}?tab=settings&open=picture). The page shrinks it to fit.`);
  assert.equal((await call("set_bot_profile", { bot: dice, banner: huge }, ok)).value, `Error: That banner is over 700 KB. Upload it in [Look in Discord](${publicUrl}/bots/${dice}?tab=settings&open=look). The page shrinks it to fit.`);
  assert.equal((await call("set_app_pictures", { bot: pebble, avatar: huge }, ok)).value, `Error: That picture is over 700 KB. Upload it in [Picture and banner](${publicUrl}/bots/${pebble}?tab=settings&open=picture). The page shrinks it to fit.`);
  assert.equal((await call("set_app_pictures", { bot: pebble, banner: huge }, ok)).value, `Error: That banner is over 700 KB. Upload it in [Picture and banner](${publicUrl}/bots/${pebble}?tab=settings&open=picture). The page shrinks it to fit.`);
  assert.equal((await call("set_app_pictures", { app: appId, avatar: huge }, ok)).value, `Error: That picture is over 700 KB. Upload it in [Picture and banner](${publicUrl}/bots/${pebble}?tab=settings&open=picture). The page shrinks it to fit.`);
  const unattached = (await api("POST", "/api/apps", { token: apps.add({ username: "Unattached" }).token })).body.id;
  assert.equal((await call("set_app_pictures", { app: unattached, avatar: huge }, ok)).value, "Error: That picture is over 700 KB. Choose a smaller file.");
  // Under its own app, the own-app words come before any picture check: the ApiError saving its profile always gave.
  assert.equal((await call("set_bot_profile", { bot: pebble, avatar: "none" }, ok)).value, "ApiError: This bot runs under its own Discord app, whose name and picture it has everywhere: change them in Settings.");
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
    node: "draws-node-2", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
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
  const saving = camelRun.hold("POST", /^\/v2\/repos\/repo_\d+\/write$/);
  const held = call("draw_picture", { prompt: "Held", kind: "picture" }, { key: "held-save" });
  await saving.arrived;
  assert.equal((await db.query("select result->>'saving' as saving from builder_calls where key = $1", [`${agentId}:held-save`])).rows[0].saving, "true");
  let retried: Awaited<typeof held> | undefined;
  const retry = call("draw_picture", { prompt: "Held", kind: "picture" }, { key: "held-save", at: other.url }).then(answer => retried = answer);
  // It looks again and again (twice in a second), asks camelRun nothing, and answers nothing meanwhile.
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.equal(retried, undefined, JSON.stringify(retried));
  assert.equal(camelRun.images.length - asked, 1);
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
  camelRun.fail("POST", /^\/v2\/repos\/repo_\d+\/write$/, 500);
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

  // The day's budget used: refuses the drawing (402 END_USER_CREDIT), in the daily limit's words; not billed,
  // it keeps no slot.
  await newTurn();
  const spentBefore = Math.round((await day()) * 1e6);
  await setBuilderMicro(5_000_000);
  const refused = await quietly(() => call("draw_picture", { prompt: "Over budget", kind: "picture" }));
  assert.match(String(refused.value), /^Error: camel-builder's own daily limit \(separate from your bots' AI budget\) is used up\. It resets in (about an hour|\d+ hours)\. No more pictures until then\./);
  assert.equal((await db.query("select count(*)::int as n from builder_calls where owner = $1 and result is null", [USERS.ana.id])).rows[0].n, 0);
  await setBuilderMicro(spentBefore);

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


  // A file path from the model is asked for only under /workspace or /bot, with no "." or ".." segment.
  for (const path of ["/workspace/../../v1/volumes/vol_x/files/a.png", "/workspace/./a.png", "/etc/passwd", "/workspace", "/workspace//a.png"]) assert.equal(agentFilePath(path), null, path);
  assert.equal(agentFilePath("/workspace/drawings/a1-picture.jpg"), "/workspace/drawings/a1-picture.jpg");
  const calls = camelRun.calls.length;
  const runtime = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
  await assert.rejects(runtime.download(agentId, { path: "/workspace/../../v1/volumes/vol_x/files/a.png" }, LIMIT), /not a file of the agent's/);
  assert.equal(camelRun.calls.length, calls);
});
