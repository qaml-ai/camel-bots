// camel-builder's secure token request (src/api/builder.ts, request_bot_token, and /api/builder/token-requests): the
// tool's call waits on a url input at <public url>/connect/<id>; the person pastes the token in the chat's card, which
// sends it to the app, never to camelRun; the app connects it (or gives an app its new token) and answers the input as
// the person; the call made again says what was connected. A real node on Postgres, with Discord (and its apps) faked at
// its HTTP boundary and camelRun at its API (tests/camelrun.ts), whose `saw` checks no token ever reached it.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault, MAX_APPS_PER_OWNER } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519, type FakeApp } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const CHANNEL = "200000000000000002";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
const apps = new FakeApps();
// Discord misbehaving, when a test says so: slow to say what a token belongs to (to send two tokens at once), or
// refusing camel's interactions endpoint.
let slowInspect = 0;
/** How many token checks have reached Discord while it was slow. */
let atDiscord = 0;
let refuseEndpoint = false;
discord.handler = async req => {
  if (slowInspect && req.method === "GET" && req.path === "/applications/@me") {
    atDiscord++;
    await new Promise(resolve => setTimeout(resolve, slowInspect));
  }
  if (refuseEndpoint && req.method === "PATCH" && req.path === "/applications/@me") return { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
  const app = await apps.handle(req);
  if (app) return app;
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  if (req.path === "/users/@me/guilds" && user) return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] };
  if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: CHANNEL, name: "general", type: 0, position: 0 }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "token-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (user: keyof typeof USERS) => signInAt(node.url, user);
const [ana, bo] = [await signIn("ana"), await signIn("bo")];
const api = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};

// The tool, as camelRun calls it: an identity token for the agent, the call's idempotency key in _meta, and once the
// person answered, their answer (inputResponses).
type Identity = { subject: string; context: Record<string, unknown>; agent: string };
const tools = `${publicUrl}/builder/mcp/v2`;
const mcp = camelRun.recorded(request => fetch(`${node.url}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit));
const agentOf = async (cookie: string, user: keyof typeof USERS): Promise<Identity> =>
  ({ subject: USERS[user].id, context: { builder: "user" }, agent: (await api(cookie, "POST", "/api/builder/session")).body.agentId });
const asAna = await agentOf(ana, "ana");
const asBo = await agentOf(bo, "bo");
type Answer = { action: "accept" | "decline" };
const requestToken = async (args: Record<string, unknown>, options: { key?: string; as?: Identity; answer?: Answer } = {}) => {
  const params = {
    name: "request_bot_token", arguments: args, ...(options.key ? { _meta: { "agent-runtime/idempotencyKey": options.key } } : {}),
    ...(options.answer ? { inputResponses: { input_1: options.answer } } : {}),
  };
  const response = await mcp(await camelRun.runtime.request(tools, { jsonrpc: "2.0", id: 1, method: "tools/call", params }, options.as ?? asAna));
  const result = (await response.json()).result;
  if (result.resultType === "input_required") return { asked: result.inputRequests.input_1.params as { mode: string; url: string; message: string } };
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, value: result.isError ? text : JSON.parse(text) };
};
/** The tool's first call: the page it asks the person to open, and that input as camelRun then has it (for ana). */
const ask = async (args: Record<string, unknown>, key: string) => {
  const { asked } = await requestToken(args, { key });
  assert.ok(asked, `${key} asked nothing`);
  const [, id] = /^https:\/\/bots\.example\/connect\/([A-Za-z0-9_-]{32})$/.exec(asked.url) ?? [];
  assert.ok(id, asked.url);
  const input = camelRun.ask(asAna.agent, { kind: "url", message: asked.message, detail: { url: asked.url, origin: publicUrl }, audience: [USERS.ana.id] });
  return { id, asked, input };
};
const submit = (cookie: string, id: string, token: string) => api(cookie, "POST", `/api/builder/token-requests/${id}`, { token });
const tokens: string[] = [];
const newApp = (partial: Partial<FakeApp>) => { const app = apps.add({ owner: USERS.ana.id, ...partial }); tokens.push(app.token); return app; };
/** A token reset in the developer portal: the old one stops working. */
const resetToken = (app: FakeApp) => {
  apps.apps.delete(app.token);
  app.token = `${Buffer.from(app.id).toString("base64url")}.Reset.${randomBytes(16).toString("hex")}`;
  apps.apps.set(app.token, app);
  tokens.push(app.token);
};

const dice = (await api(ana, "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;

test("connect: asked in the chat, added on the card's page for the owner only, never seen by camelRun", async () => {
  const { id, asked, input } = await ask({ bot: "dice" }, "call-1");
  assert.deepEqual([asked.mode, asked.message], ["url", "Connect your Discord app for @dice: add its bot token"]);
  // Made again before an answer (a lost connection): the same request.
  assert.equal((await requestToken({ bot: "dice" }, { key: "call-1" })).asked?.url, asked.url);
  assert.equal((await db.query("select count(*)::int as n from builder_token_requests")).rows[0].n, 1);

  const shown = await api(ana, "GET", `/api/builder/token-requests/${id}`);
  assert.equal(shown.status, 200);
  assert.deepEqual({ ...shown.body, expiresAt: undefined }, { id, purpose: "connect", bot: { id: dice, name: "dice" }, app: null, state: "pending", expiresAt: undefined });
  assert.ok(Math.abs(Date.parse(shown.body.expiresAt) - Date.now() - 86_400_000) < 60_000);

  // Someone else's, or none: not found, and nothing connected.
  const sparky = newApp({ username: "Sparky", codeGrant: true });
  assert.equal((await api(bo, "GET", `/api/builder/token-requests/${id}`)).status, 404);
  assert.equal((await submit(bo, id, sparky.token)).status, 404);
  assert.equal((await api(ana, "GET", "/api/builder/token-requests/nope")).status, 404);
  // A cross-site POST: refused (CSRF), as other changes are.
  const csrf = await fetch(`${node.url}/api/builder/token-requests/${id}`, { method: "POST", headers: { cookie: ana, "content-type": "application/json" }, body: JSON.stringify({ token: sparky.token }) });
  assert.equal(csrf.status, 403);
  assert.equal(sparky.endpoint, null);

  // A token Discord doesn't take: the connect error as POST /api/apps answers it, and the request stays open.
  const bad = `${Buffer.from("700000000000009999").toString("base64url")}.Nope.${"y".repeat(30)}`;
  tokens.push(bad);
  const refused = await submit(ana, id, bad);
  assert.deepEqual([refused.status, refused.body.error.code], [400, "invalid_token"]);
  assert.equal(input.state, "pending");
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${id}`)).body.state, "pending");

  // The right one: the app connected, the request done, and camel-builder's input accepted as ana, with no content.
  const added = await submit(ana, id, sparky.token);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual([added.body.app.id, added.body.app.name, added.body.app.status, added.body.answered], [sparky.id, "Sparky", "ready", true]);
  assert.equal(sparky.endpoint, `${publicUrl}/interactions/${sparky.id}`);
  assert.equal(input.state, "answered");
  assert.deepEqual(input.answer?.by, { via: "api", actor: USERS.ana.id });
  assert.equal(input.answer?.content, undefined);
  assert.deepEqual((await api(ana, "GET", `/api/builder/token-requests/${id}`)).body.app, { id: sparky.id, name: "Sparky", status: "ready" });
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${id}`)).body.state, "done");
  // Closed now: another token isn't taken for it.
  const twice = await submit(ana, id, sparky.token);
  assert.deepEqual([twice.status, twice.body.error.code], [409, "request_closed"]);

  // camelRun calls again with the answer: what was connected, never the token.
  const done = await requestToken({ bot: "dice" }, { key: "call-1", answer: { action: "accept" } });
  assert.equal(done.error, false, done.value);
  assert.deepEqual(done.value, {
    done: true, purpose: "connect", bot: { id: dice, name: "dice" },
    app: { id: sparky.id, name: "Sparky", status: "ready", messageContent: true, serverMembers: false, messages: "connecting", requiresCodeGrant: true, installUrl: added.body.app.installUrl,
      // A new app's dashboard isn't set up to open inside Discord: step 1 is next.
      inDiscord: { activities: "off", clientSecret: false, redirect: "unknown", openedOnce: false, next: { step: 1,
        do: `In URL Mappings, paste ${new URL(publicUrl).host}/activity into TARGET and press Save Changes. Then, in Settings, turn on Enable Activities and tick the iOS and Android boxes.`,
        url: `https://discord.com/developers/applications/${sparky.id}/embedded/url-mappings` } } },
  });
  for (const token of tokens) assert.equal(camelRun.saw(token), false, "camelRun saw a token");
});

test("replace: a new token for an app the person owns; its bot keeps its channels", async () => {
  const pebble = newApp({ username: "Pebble", guilds: [{ id: GUILD, name: "Test server" }] });
  assert.equal((await api(ana, "POST", "/api/apps", { token: pebble.token })).status, 200);
  const rock = (await api(ana, "POST", "/api/bots", { name: "rock", description: "A rock" })).body.id as string;
  await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true) on conflict (guild) do update set installed = true", [GUILD]);
  assert.equal((await api(ana, "POST", `/api/bots/${rock}/bindings`, { guildId: GUILD, channelId: CHANNEL })).status, 201);
  assert.equal((await api(ana, "PUT", `/api/bots/${rock}/app`, { appId: pebble.id })).status, 200);
  const before = (await api(ana, "GET", `/api/bots/${rock}`)).body;
  assert.deepEqual(before.bindings.map((binding: { channelId: string }) => binding.channelId), [CHANNEL]);

  // bo's agent can't ask for ana's app, nor name her bot.
  assert.match((await requestToken({ app: pebble.id }, { key: "bo-1", as: asBo })).value, /No Discord app .* among this person's apps/);
  assert.match((await requestToken({ bot: "dice" }, { key: "bo-2", as: asBo })).value, /No bot "dice" among this person's bots/);
  assert.match((await requestToken({ bot: "dice", app: pebble.id }, { key: "both" })).value, /Pass bot or app, not both/);

  resetToken(pebble);
  const { id, asked, input } = await ask({ app: pebble.id }, "call-2");
  assert.equal(asked.message, "Add a new bot token for Pebble");
  assert.deepEqual({ ...(await api(ana, "GET", `/api/builder/token-requests/${id}`)).body, expiresAt: undefined },
    { id, purpose: "replace", bot: null, app: { id: pebble.id, name: "Pebble", status: "ready" }, state: "pending", expiresAt: undefined });
  // Another app's token: refused, and the request stays open.
  const sparky = [...apps.apps.values()].find(app => app.username === "Sparky")!;
  const other = await submit(ana, id, sparky.token);
  assert.deepEqual([other.status, other.body.error.code], [400, "invalid_token"]);
  assert.equal(input.state, "pending");

  const added = await submit(ana, id, pebble.token);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual([added.body.app.id, added.body.app.botId, added.body.answered], [pebble.id, rock, true]);
  const after = (await api(ana, "GET", `/api/bots/${rock}`)).body;
  assert.deepEqual([after.name, after.app.id, after.bindings], [before.name, pebble.id, before.bindings]);

  const done = await requestToken({ app: pebble.id }, { key: "call-2", answer: { action: "accept" } });
  assert.deepEqual([done.value.done, done.value.purpose, done.value.app.id, done.value.app.requiresCodeGrant, done.value.bot], [true, "replace", pebble.id, false, undefined]);
  for (const token of tokens) assert.equal(camelRun.saw(token), false, "camelRun saw a token");
});

test("closed requests: expired, or no longer waited on, are refused before anything connects", async () => {
  const late = newApp({ username: "Late" });
  // A newer message closed camel-builder's input (superseded): 409, and the app is not connected.
  const superseded = await ask({}, "call-3");
  superseded.input.state = "superseded";
  const closed = await submit(ana, superseded.id, late.token);
  assert.deepEqual([closed.status, closed.body.error.code], [409, "request_closed"]);
  // camelRun never had it (the call's input wasn't recorded): the same.
  const { asked } = await requestToken({}, { key: "call-4" });
  const unrecorded = /\/connect\/(.+)$/.exec(asked!.url)![1];
  assert.equal((await submit(ana, unrecorded, late.token)).body.error.code, "request_closed");
  // An agent camelRun no longer has: the same.
  const gone = await ask({}, "call-9");
  await db.query("update builder_token_requests set agent = 'agt_gone' where id = $1", [gone.id]);
  assert.equal((await submit(ana, gone.id, late.token)).body.error.code, "request_closed");
  // A question for the same path at another address is not this request's.
  const { asked: away } = await requestToken({}, { key: "call-15" });
  const awayId = /\/connect\/(.+)$/.exec(away!.url)![1];
  camelRun.ask(asAna.agent, { kind: "url", message: away!.message, detail: { url: `https://elsewhere.example/connect/${awayId}` }, audience: [USERS.ana.id] });
  assert.equal((await submit(ana, awayId, late.token)).body.error.code, "request_closed");
  // camelRun failing to say what the agent waits on: try again later, and nothing connects meanwhile.
  const unsure = await ask({}, "call-10");
  camelRun.fail("GET", /\/inputs$/, 500);
  const failed = await submit(ana, unsure.id, late.token);
  assert.deepEqual([failed.status, failed.body.error.code], [503, "builder_unavailable"]);
  assert.equal(unsure.input.state, "pending");
  // Expired (a day on): shown so, and refused.
  const expired = await ask({}, "call-5");
  await db.query("update builder_token_requests set expires_at = now() - interval '1 minute' where id = $1", [expired.id]);
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${expired.id}`)).body.state, "expired");
  assert.equal((await submit(ana, expired.id, late.token)).body.error.code, "request_closed");
  assert.equal(expired.input.state, "pending");
  assert.equal(late.endpoint, null);
  assert.equal((await api(ana, "GET", "/api/apps")).body.some((app: { id: string }) => app.id === late.id), false);
  assert.equal(camelRun.saw(late.token), false);
});

test("camelRun not taking the answer: the app is connected all the same, and answered says it wasn't told", async () => {
  const quiet = newApp({ username: "Quiet" });
  const { asked } = await requestToken({}, { key: "call-8" });
  const id = /\/connect\/(.+)$/.exec(asked!.url)![1];
  // The input is someone else's to answer (camelRun refuses ana's answer).
  const input = camelRun.ask(asAna.agent, { kind: "url", message: asked!.message, detail: { url: asked!.url }, audience: [USERS.bo.id] });
  const added = await submit(ana, id, quiet.token);
  assert.deepEqual([added.status, added.body.app.id, added.body.answered], [200, quiet.id, false]);
  assert.equal(input.state, "pending");
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${id}`)).body.state, "done");
  // The chat accepts it instead: the call made again finds the app.
  assert.deepEqual((await requestToken({}, { key: "call-8", answer: { action: "accept" } })).value.app.id, quiet.id);
  assert.equal(camelRun.saw(quiet.token), false);
});

test("declined, or accepted without a token: nothing connected, and the call says so", async () => {
  const declined = await ask({ bot: dice }, "call-6");
  assert.deepEqual((await requestToken({ bot: dice }, { key: "call-6", answer: { action: "decline" } })).value, { done: false, reason: "The person chose not to add a token now" });
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${declined.id}`)).body.state, "pending");
  await ask({}, "call-7");
  const empty = await requestToken({}, { key: "call-7", answer: { action: "accept" } });
  assert.deepEqual([empty.error, empty.value], [true, "Error: No token was added: the person closed the card without one"]);
  // A call camelRun gave no key: it couldn't find its answer, so it doesn't ask.
  assert.match((await requestToken({})).value, /no key to find its answer by/);
});

const claimOf = async (id: string) => (await db.query("select claimed_until from builder_token_requests where id = $1", [id])).rows[0].claimed_until;

test("two tokens sent at once for one request: one is taken, the other is a 409, and only one app connects", async () => {
  const [first, second] = [newApp({ username: "First" }), newApp({ username: "Second" })];
  const { id, input } = await ask({}, "call-11");
  slowInspect = 300;
  let answers: Array<{ status: number; body: any }>;
  try { answers = await Promise.all([submit(ana, id, first.token), submit(ana, id, second.token)]); }
  finally { slowInspect = 0; }
  assert.deepEqual(answers.map(answer => answer.status).sort(), [200, 409]);
  const lost = answers.find(answer => answer.status === 409)!;
  assert.deepEqual([lost.body.error.code, lost.body.error.message], ["request_closed", "A token is being added for this right now."]);
  const won = answers.find(answer => answer.status === 200)!.body.app.id;
  assert.deepEqual([first, second].filter(app => app.endpoint !== null).map(app => app.id), [won]);
  assert.deepEqual((await api(ana, "GET", "/api/apps")).body.filter((app: { id: string }) => app.id === first.id || app.id === second.id).map((app: { id: string }) => app.id), [won]);
  assert.equal(input.state, "answered");
  assert.equal(await claimOf(id), null);

  // A claim held (a token being added) refuses another; one whose time is up (its attempt died) doesn't.
  const third = newApp({ username: "Third" });
  const held = await ask({}, "call-12");
  await db.query("update builder_token_requests set claimed_until = now() + interval '1 minute' where id = $1", [held.id]);
  assert.equal((await submit(ana, held.id, third.token)).body.error.message, "A token is being added for this right now.");
  await db.query("update builder_token_requests set claimed_until = now() - interval '1 second' where id = $1", [held.id]);
  assert.equal((await submit(ana, held.id, third.token)).status, 200);
  assert.equal(await claimOf(held.id), null);
  // Not wanted any more: let it go (the person has MAX_APPS_PER_OWNER apps at most).
  for (const app of [won, third.id]) assert.equal((await api(ana, "DELETE", `/api/apps/${app}`)).status, 204);
  for (const token of tokens) assert.equal(camelRun.saw(token), false, "camelRun saw a token");
});

const claimNow = async (id: string) => (await db.query("select claim from builder_token_requests where id = $1", [id])).rows[0].claim as string | null;
const until = async (check: () => Promise<boolean>) => {
  for (const end = Date.now() + 5_000; !(await check());) {
    if (Date.now() > end) throw new Error("Timed out waiting");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
/**
 * Two tokens for one request, the first so slow (Discord slow to check tokens) that its claim lapses and the second
 * takes the request over while the first is still at Discord: both answers, and the second's claim.
 */
const overtaken = async (id: string, first: string, second: string) => {
  slowInspect = 600;
  try {
    // The first has claimed the request and is at Discord: its claim lapses.
    const before = atDiscord;
    const slow = submit(ana, id, first);
    await until(async () => atDiscord > before);
    const lapsed = await claimNow(id);
    await db.query("update builder_token_requests set claimed_until = now() - interval '1 second' where id = $1", [id]);
    // The second takes the request over, and is at Discord too.
    const meanwhile = atDiscord;
    const fast = submit(ana, id, second);
    await until(async () => atDiscord > meanwhile);
    const taken = await claimNow(id);
    assert.ok(taken && taken !== lapsed, "the second took the request over");
    const slowAnswer = await slow;
    // The second is still at Discord (two slow checks): its claim is untouched by the first's end.
    return { slow: slowAnswer, claimAfterSlow: await claimNow(id), taken, fast: await fast };
  } finally { slowInspect = 0; }
};

test("an attempt whose claim lapsed and was taken over changes nothing: its failure keeps the other's claim, and it connects nothing", async () => {
  // It fails (a bad token): letting its claim go leaves the one that took over.
  const failing = await ask({}, "call-17");
  const bad = `${Buffer.from("700000000000009998").toString("base64url")}.Nope.${"z".repeat(30)}`;
  tokens.push(bad);
  const later = newApp({ username: "Later" });
  const first = await overtaken(failing.id, bad, later.token);
  assert.equal(first.slow.status, 400);
  assert.equal(first.claimAfterSlow, first.taken, "the failed attempt let go of its own claim only");
  assert.equal(first.fast.status, 200, JSON.stringify(first.fast.body));
  assert.equal(failing.input.state, "answered");

  // Its token is good: it stops before connecting (its claim is not its own any more), and only the other's app connects.
  const racing = await ask({}, "call-18");
  const [slowApp, fastApp] = [newApp({ username: "Slow" }), newApp({ username: "Fast" })];
  const second = await overtaken(racing.id, slowApp.token, fastApp.token);
  assert.deepEqual([second.slow.status, second.slow.body.error.message], [409, "A token is being added for this right now."]);
  assert.equal(second.claimAfterSlow, second.taken);
  assert.equal(second.fast.status, 200, JSON.stringify(second.fast.body));
  assert.deepEqual([slowApp.endpoint, fastApp.endpoint], [null, `${publicUrl}/interactions/${fastApp.id}`]);
  assert.equal(racing.input.state, "answered");
  for (const app of [later.id, fastApp.id]) assert.equal((await api(ana, "DELETE", `/api/apps/${app}`)).status, 204);
  for (const token of tokens) assert.equal(camelRun.saw(token), false, "camelRun saw a token");
});

test("the bot and the app are labels: removed while it waits, the request and the call say so", async () => {
  // The bot it was for is deleted: the request goes on without it.
  const temp = (await api(ana, "POST", "/api/bots", { name: "temp", description: "Short-lived" })).body.id as string;
  const forTemp = await ask({ bot: "temp" }, "call-13");
  assert.equal((await api(ana, "DELETE", `/api/bots/${temp}`)).status, 204);
  assert.equal((await api(ana, "GET", `/api/builder/token-requests/${forTemp.id}`)).body.bot, null);
  const tempApp = newApp({ username: "Temp" });
  assert.equal((await submit(ana, forTemp.id, tempApp.token)).status, 200);
  // Its app removed after it was added: the call made again says so.
  assert.equal((await api(ana, "DELETE", `/api/apps/${tempApp.id}`)).status, 204);
  assert.deepEqual((await requestToken({ bot: "temp" }, { key: "call-13", answer: { action: "accept" } })).value, "Error: The token was added, but its app has been removed since (list_apps)");

  // The app a new token was for is removed while it waits: closed, and the call made again says why.
  const quiet = [...apps.apps.values()].find(app => app.username === "Quiet")!;
  const forQuiet = await ask({ app: quiet.id }, "call-14");
  assert.equal((await api(ana, "DELETE", `/api/apps/${quiet.id}`)).status, 204);
  assert.deepEqual((await api(ana, "GET", `/api/builder/token-requests/${forQuiet.id}`)).body.app, null);
  const removed = await submit(ana, forQuiet.id, quiet.token);
  assert.deepEqual([removed.status, removed.body.error.message], [409, "The app this token was for has been removed."]);
  assert.equal((await api(ana, "GET", "/api/apps")).body.some((app: { id: string }) => app.id === quiet.id), false, "not connected again");
  assert.deepEqual((await requestToken({ app: quiet.id }, { key: "call-14", answer: { action: "accept" } })).value, "Error: No token was added: the app it was for has been removed (list_apps)");
});

test("Discord refusing the token (another's app, another account's, one too many, the endpoint): the request stays open", async () => {
  const { id, input } = await ask({ bot: "dice" }, "call-16");
  const refused = async (token: string, status: number, code: string) => {
    const answer = await submit(ana, id, token);
    assert.deepEqual([answer.status, answer.body.error.code], [status, code], JSON.stringify(answer.body));
    assert.deepEqual([input.state, await claimOf(id)], ["pending", null]);
  };
  // An app ana doesn't own on Discord.
  await refused(newApp({ username: "Bo's", owner: USERS.bo.id }).token, 403, "not_owner");
  // One on a team of both, which bo connected first.
  const shared = newApp({ username: "Shared", team: { owner_user_id: USERS.bo.id, members: [{ membership_state: 2, role: "admin", user: { id: USERS.ana.id } }] } });
  assert.equal((await api(bo, "POST", "/api/apps", { token: shared.token })).status, 200);
  await refused(shared.token, 409, "taken");
  assert.equal((await api(bo, "DELETE", `/api/apps/${shared.id}`)).status, 204);
  // Discord refusing camel's interactions endpoint.
  refuseEndpoint = true;
  try { await refused(newApp({ username: "Unreachable" }).token, 502, "endpoint"); }
  finally { refuseEndpoint = false; }
  // One app past the limit.
  while ((await api(ana, "GET", "/api/apps")).body.length < MAX_APPS_PER_OWNER) assert.equal((await api(ana, "POST", "/api/apps", { token: newApp({}).token })).status, 200);
  await refused(newApp({ username: "One more" }).token, 409, "limit");
  for (const token of tokens) assert.equal(camelRun.saw(token), false, "camelRun saw a token");
});

test("connect asks nothing once the person has as many apps as there can be", async () => {
  for (let n = 0; n < MAX_APPS_PER_OWNER; n++) assert.equal((await api(bo, "POST", "/api/apps", { token: apps.add({ owner: USERS.bo.id, username: `Bo ${n}` }).token })).status, 200);
  assert.match((await requestToken({}, { key: "bo-3", as: asBo })).value, new RegExp(`has ${MAX_APPS_PER_OWNER} Discord apps connected, the most there can be`));
  assert.equal((await db.query("select count(*)::int as n from builder_token_requests where owner = $1", [USERS.bo.id])).rows[0].n, 0);
});

