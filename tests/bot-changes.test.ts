import { managerFixture } from "./manager-fixture.ts";
// Who changed what on a bot (src/api/bot-changes.ts; docs/operations/observability.md, "Who changed what"): the web
// app's changes with who made each and short old and new values; sharing's invites, joins, an editor's change, removals
// and leaving; camel-builder's and a shared bot's manager agent's changes as the person they worked for; the ops reads;
// never a token; a deleted bot's rows going with it. A real node on Postgres, with Discord faked at its HTTP boundary and
// camelRun at its API and identity tokens.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { draftKey } from "../src/api/builder.ts";
import { Drafts } from "../src/api/drafts.ts";
import { sourceHash } from "../src/api/bots.ts";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { managerKey } from "../src/api/bot-managers.ts";
import { DETAIL_CHARS, changesVia, currentVia, listChanges, recordChange, summarize } from "../src/api/bot-changes.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const GUILD = "100000000000000007";
const GENERAL = "200000000000000007";
const USERS = {
  ana: { id: "300000000000000071", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000072", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000073", username: "cy", global_name: "Cy", avatar: null },
};
type Who = keyof typeof USERS;
const publicUrl = "https://bots.example";
const OPS = "ops-token-of-at-least-32-characters-long";

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
    return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
  }
  const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as Who | undefined;
  if (req.path === "/users/@me" && user) return { body: USERS[user] };
  // Ana owns the server the bots go into.
  if (req.path === "/users/@me/guilds" && user) return { body: user === "ana" ? [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] : [] };
  if (req.path === `/guilds/${GUILD}/channels`) return { body: [{ id: GENERAL, name: "general", type: 0, position: 0 }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "changes-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  ops: { token: OPS, operator: tokenOperator(OPS), watch: false },
  managerSweepMs: 3_600_000,
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Test server', true)", [GUILD]);

const cookies = {} as Record<Who, string>;
for (const who of Object.keys(USERS) as Who[]) cookies[who] = await signInAt(node.url, who);
const api = async (who: Who, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method, headers: { cookie: cookies[who], ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const ops = async (path: string) => {
  const response = await fetch(`${node.url}/ops/${path}`, { headers: { authorization: `Bearer ${OPS}` } });
  return { status: response.status, body: await response.json() };
};

type Identity = { subject: string; context: Record<string, unknown>; agent: string };
const tools = `${publicUrl}/builder/mcp/v2`;
const builders = {} as Record<Who, Identity>;
for (const who of Object.keys(USERS) as Who[]) {
  builders[who] = { subject: USERS[who].id, context: { builder: "user" }, agent: (await api(who, "POST", "/api/builder/session")).body.agentId };
}
let keys = 0;
/** A tools/call as camelRun makes it, in run `run` (its request id). */
const call = async (name: string, args: Record<string, unknown>, as: Identity, options: { run?: string } = {}) => {
  const target = as.context.builder === "manager" ? `${publicUrl}/builder/mcp/v2/manager` : tools;
  const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "agent-runtime/idempotencyKey": `k-${++keys}` } } };
  const request = new Request(target, {
    method: "POST", body: JSON.stringify(message),
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(as, target, { claims: options.run ? { req: options.run } : {} })}` },
  });
  const result = (await (await fetch(`${node.url}${new URL(request.url).pathname}`, { method: request.method, headers: request.headers, body: request.body, duplex: "half" } as RequestInit)).json()).result;
  const text = (result.content[0] as { text: string }).text;
  return { error: result.isError === true, value: result.isError || result._meta?.["camelrun/spawn"] ? text : JSON.parse(text) };
};
/** A run of a person's camel-builder (as camelRun records it), for the briefs it sends. */
const runOf = (who: Who, prompt: string) => {
  const id = `run_${who}_${randomBytes(4).toString("hex")}`;
  camelRun.agent(builders[who].agent)!.requests.set(id, { id, state: "running", prompt });
  return id;
};
/** A bot's changes, oldest first: kind, who, how and the detail. */
const changes = async (bot: string) => (await listChanges(db, { bot, limit: 500 })).reverse().map(change => [change.kind, change.person, change.via, change.detail]);
/** Make a named invite without putting its token in test output. */
async function invite(bot: string, username: string) {
  const made = await api("ana", "POST", `/api/bots/${bot}/invites`, { username });
  assert.equal(made.status, 201);
  return { id: made.body.invite.id as string, token: new URL(made.body.url).pathname.replace("/join/", "") };
}

test("publish offers test settings and an editor can copy selected values after publishing", { skip }, async () => {
  const bot = (await api("ana", "POST", "/api/bots", { name: "test-welcome", description: "Welcomes people" })).body.id as string;
  const config = `/api/bots/${bot}/config`, offer = `${config}/test-settings`;
  // The builder's draft and the saved code, in the bot's camelRun repo (as main's config tests make them).
  const drafts = new Drafts(db, id => draftKey(publicUrl, id), camelRun.v2DraftsConfig);
  const repoId = await drafts.ensureRepo(bot);
  const schema = {
    enabled: { type: "boolean", label: "Enabled", default: true },
    greeting: { type: "text", label: "Greeting", default: "Hello" },
  };
  const source = `export const manifest = { storage: "server", config: ${JSON.stringify(schema)} }; export default { async message() {} };`;
  const save = (code: string) => db.query("update app_bots set saved_snapshot = $2, saved_hash = $3 where bot = $1", [bot, camelRun.commitRepo(repoId, { "bot.ts": code }), sourceHash({ "bot.ts": code })]);
  await drafts.write(bot, [{ path: "bot.ts", content: source }]);
  const preview = `${config}?preview=true`;
  const { revision, schemaVersion } = (await api("ana", "GET", preview)).body;
  assert.equal((await api("ana", "PATCH", preview, { values: { enabled: false, greeting: "Welcome!" }, revision, schemaVersion })).status, 200);

  const review = async () => (await api("ana", "GET", `/api/bots/${bot}/changes`)).body.testSettings;
  const settings = [
    { key: "enabled", field: schema.enabled, value: false, live: true },
    { key: "greeting", field: schema.greeting, value: "Welcome!", live: "Hello" },
  ];
  const chosen = settings.map(({ key, value }) => ({ key, value }));
  const enabled = { settings: [chosen[0]] };
  await save("export default {");
  assert.deepEqual(await review(), [], "a broken saved bundle has no offer, even with a valid preview draft");
  await save(source);
  assert.deepEqual(await review(), settings);
  assert.deepEqual(await api("ana", "GET", offer), { status: 200, body: { settings: [] } });
  const unpublished = await api("ana", "POST", offer, enabled);
  assert.deepEqual([unpublished.status, unpublished.body.error.code], [409, "not_published"]);

  const first = await node.versions.create(bot, "", { storage: "server" });
  await node.release(bot, first.version);
  assert.deepEqual(await review(), settings, "the first version with settings may come after a release");
  assert.deepEqual((await api("ana", "GET", offer)).body, { settings: [] });
  const published = await api("ana", "POST", `/api/bots/${bot}/release`, {});
  assert.equal(published.status, 200, JSON.stringify(published.body));
  assert.deepEqual(await review(), []);
  assert.deepEqual((await api("ana", "GET", config)).body.overrides, {});
  assert.deepEqual((await api("ana", "GET", offer)).body, { settings });

  assert.equal((await api("bo", "GET", offer)).status, 404);
  assert.equal((await api("bo", "POST", offer, enabled)).status, 404);
  const forBo = await invite(bot, "bo");
  assert.equal((await api("bo", "POST", `/api/bot-invites/${forBo.token}/join`)).status, 200);
  assert.deepEqual((await api("bo", "GET", offer)).body, { settings });
  for (const body of [{ keys: ["enabled"] }, { settings: [] }, { settings: [{ key: "enabled" }] },
    { settings: [chosen[0], { key: "enabled", value: true }] },
    { settings: Array.from({ length: 101 }, (_, i) => ({ key: `setting${i}`, value: i })) }]) {
    assert.equal((await api("bo", "POST", offer, body)).status, 400);
  }
  const editTestGreeting = async (greeting: string) => {
    const { revision, schemaVersion } = (await api("ana", "GET", preview)).body;
    assert.equal((await api("ana", "PATCH", preview, { values: { greeting }, revision, schemaVersion })).status, 200);
  };
  await editTestGreeting("Welcome back!");
  const changed = await api("bo", "POST", offer, { settings: chosen });
  assert.deepEqual([changed.status, changed.body.error], [409, { code: "config_conflict", message: "Test settings changed. Reload and try again." }]);
  assert.deepEqual((await api("ana", "GET", config)).body.overrides, {}, "even the unchanged enabled setting was refused");
  await editTestGreeting("Welcome!");
  const copied = await api("bo", "POST", offer, enabled);
  assert.equal(copied.status, 200);
  assert.deepEqual(copied.body.overrides, { enabled: false });
  assert.deepEqual(copied.body.values, { enabled: false, greeting: "Hello" });
  assert.deepEqual(copied.body, (await api("bo", "GET", config)).body);
  assert.deepEqual((await api("bo", "GET", offer)).body, { settings: [settings[1]] });
  const stale = await api("bo", "POST", offer, { settings: [chosen[1], chosen[0]] });
  assert.deepEqual([stale.status, stale.body.error], [409, { code: "config_conflict", message: "Test settings changed. Reload and try again." }]);
  assert.deepEqual((await api("bo", "GET", config)).body, copied.body, "a stale selection copies nothing");
  assert.deepEqual((await changes(bot)).filter(([kind]) => kind === "settings"), [["settings", USERS.bo.id, "web", { fields: ["enabled"] }]]);
  assert.equal((await api("ana", "DELETE", `/api/bots/${bot}/preview`)).status, 204);
  assert.deepEqual((await api("ana", "GET", offer)).body, { settings: [] });
  const reset = await api("ana", "POST", offer, { settings: [chosen[1]] });
  assert.deepEqual([reset.status, reset.body.error.code], [409, "config_conflict"]);
});

test("the web app's changes: who made each, how, and short old and new values", { skip }, async () => {
  const dice = (await api("ana", "POST", "/api/bots", { name: "dice", description: "Rolls dice" })).body.id as string;
  const { rows: [before] } = await db.query("select avatar_emoji from app_bots where bot = $1", [dice]);
  assert.equal((await api("ana", "PATCH", `/api/bots/${dice}`, { name: "dice-two", avatarEmoji: "🎲", voice: "aria", paused: true })).status, 200);
  // The same values again change nothing; a new description is recorded without its text.
  assert.equal((await api("ana", "PATCH", `/api/bots/${dice}`, { name: "dice-two", avatarEmoji: "🎲", voice: "aria", paused: true })).status, 200);
  assert.equal((await api("ana", "PATCH", `/api/bots/${dice}`, { description: "Rolls dice, loudly", paused: false })).status, 200);
  assert.equal((await api("ana", "POST", `/api/bots/${dice}/release`, {})).status, 200);
  assert.equal((await api("ana", "PATCH", `/api/bots/${dice}/versions/1`, { label: "first" })).status, 200);
  assert.equal((await api("ana", "POST", `/api/bots/${dice}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  assert.equal((await api("ana", "DELETE", `/api/bots/${dice}/bindings/${GUILD}/${GENERAL}`)).status, 204);
  // Webhooks by name only: never their URLs, which hold their tokens.
  const hook = await api("ana", "POST", `/api/bots/${dice}/webhooks`, { name: "orders" });
  assert.equal(hook.status, 200, JSON.stringify(hook.body));
  const rotated = await api("ana", "POST", `/api/bots/${dice}/webhooks/orders/rotate`);
  assert.equal(rotated.status, 200);
  assert.equal((await api("ana", "DELETE", `/api/bots/${dice}/webhooks/orders`)).status, 204);
  const stored = JSON.stringify((await db.query("select * from bot_changes where bot = $1", [dice])).rows);
  for (const url of [hook.body.url, rotated.body.url]) assert.equal(stored.includes(new URL(url).pathname.split("/").at(-1)!), false);
  const ana = USERS.ana.id;
  assert.deepEqual(await changes(dice), [
    ["created", ana, "web", { name: "dice" }],
    ["renamed", ana, "web", { name: { from: "dice", to: "dice-two" } }],
    ...before.avatar_emoji === "🎲" ? [] : [["picture", ana, "web", { emoji: { from: before.avatar_emoji, to: "🎲" } }]],
    ["voice", ana, "web", { voice: { from: null, to: "aria" } }],
    ["paused", ana, "web", null],
    ["description", ana, "web", null],
    ["resumed", ana, "web", null],
    ["released", ana, "web", { version: 1 }],
    ["version_label", ana, "web", { version: 1, label: "first" }],
    ["channel_added", ana, "web", { guild: GUILD, channel: GENERAL }],
    ["channel_removed", ana, "web", { guild: GUILD, channel: GENERAL, leftServer: true }],
    ["webhook_added", ana, "web", { name: "orders" }],
    ["webhook_rotated", ana, "web", { name: "orders" }],
    ["webhook_removed", ana, "web", { name: "orders" }],
  ]);
  // The ops reads: newest first, with names, and the latest in `bot`.
  const read = await ops(`changes/dice-two`);
  assert.equal(read.status, 200);
  const [latest] = read.body.changes;
  assert.deepEqual([latest.kind, latest.personName, latest.botName, latest.summary], ["webhook_removed", "Ana", "dice-two", 'name: "orders"']);
  assert.equal(read.body.changes.find((change: { kind: string }) => change.kind === "renamed").summary, 'name: "dice" → "dice-two"');
  assert.equal(read.body.changes.find((change: { kind: string }) => change.kind === "channel_removed").summary, `server: "Test server" (${GUILD}); channel: #general (${GENERAL}); leftServer`);
  assert.deepEqual((await ops(`changes/${dice}?limit=2`)).body.changes.map((change: { kind: string }) => change.kind), ["webhook_removed", "webhook_rotated"]);
  const older = (await ops(`changes/${dice}?limit=2&before=${latest.id}`)).body.changes;
  assert.deepEqual(older.map((change: { kind: string }) => change.kind), ["webhook_rotated", "webhook_added"]);
  const shown = (await ops(`bots/${dice}`)).body.bot.changes;
  assert.deepEqual([shown.length, shown[0].kind, shown[0].id], [10, "webhook_removed", latest.id]);
  assert.ok((await ops(`changes?by=${ana}`)).body.changes.every((change: { person: string }) => change.person === ana));
  assert.ok((await ops("changes?by=Ana")).body.changes.some((change: { bot: string }) => change.bot === dice));
  assert.equal((await ops("changes/no-such-bot")).status, 404);
  assert.equal((await ops("changes?by=nobody-at-all")).status, 404);
  assert.equal((await ops("changes")).status, 400);
  assert.equal((await ops(`changes/${dice}?limit=501`)).status, 400);
  // Deleted, its rows go with it.
  assert.equal((await api("ana", "DELETE", `/api/bots/${dice}`)).status, 204);
  assert.deepEqual(await changes(dice), []);
});

test("sharing: who invited whom, joined, changed the bot, removed someone and left; never an invite's token", async () => {
  const mochi = (await api("ana", "POST", "/api/bots", { name: "mochi", description: "Says hi" })).body.id as string;
  const forBo = await invite(mochi, "bo");
  const forCy = await invite(mochi, "cy");
  assert.equal((await api("ana", "DELETE", `/api/bots/${mochi}/invites/${forCy.id}`)).status, 200);
  assert.equal((await api("bo", "POST", `/api/bot-invites/${forBo.token}/join`)).status, 200);
  // An editor's change is theirs.
  assert.equal((await api("bo", "PATCH", `/api/bots/${mochi}`, { name: "mochi-two" })).status, 200);
  assert.equal((await api("ana", "DELETE", `/api/bots/${mochi}/collaborators/${USERS.bo.id}`)).status, 204);
  const again = await invite(mochi, "bo");
  assert.equal((await api("bo", "POST", `/api/bot-invites/${again.token}/join`)).status, 200);
  assert.equal((await api("bo", "DELETE", `/api/bots/${mochi}/collaborators/${USERS.bo.id}`)).status, 204);
  const [ana, bo] = [USERS.ana.id, USERS.bo.id];
  assert.deepEqual(await changes(mochi), [
    ["created", ana, "web", { name: "mochi" }],
    ["invite_made", ana, "web", { invite: forBo.id, username: "bo", days: 7 }],
    ["invite_made", ana, "web", { invite: forCy.id, username: "cy", days: 7 }],
    ["invite_cancelled", ana, "web", { invite: forCy.id }],
    ["shared", bo, "web", { firstJoin: true }],
    ["editor_joined", bo, "web", { invite: forBo.id }],
    ["renamed", bo, "web", { name: { from: "mochi", to: "mochi-two" } }],
    ["editor_removed", ana, "web", { editor: bo }],
    ["unshared", ana, "web", { lastEditorLeft: true }],
    ["invite_made", ana, "web", { invite: again.id, username: "bo", days: 7 }],
    ["shared", bo, "web", { firstJoin: true }],
    ["editor_joined", bo, "web", { invite: again.id }],
    ["editor_left", bo, "web", null],
    ["unshared", bo, "web", { lastEditorLeft: true }],
  ]);
  const read = (await ops(`changes/${mochi}`)).body.changes;
  assert.equal(read.find((change: { kind: string }) => change.kind === "editor_removed").summary, `editor: "Bo" (${bo})`);
  const stored = JSON.stringify((await db.query("select * from bot_changes where bot = $1", [mochi])).rows);
  for (const token of [forBo.token, forCy.token, again.token]) assert.equal(stored.includes(token), false);
  // Turned on and off by hand: its owner's.
  assert.equal((await api("ana", "PUT", `/api/bots/${mochi}/sharing`)).status, 200);
  assert.equal((await api("ana", "DELETE", `/api/bots/${mochi}/sharing`)).status, 200);
  assert.deepEqual((await changes(mochi)).slice(-2), [["shared", ana, "web", null], ["unshared", ana, "web", { editors: 0 }]]);
});

test("history: owners and editors see who changed what, newest first, by name and never by id; nobody else sees it", async () => {
  const quiz = (await api("ana", "POST", "/api/bots", { name: "quiz", description: "Asks questions" })).body.id as string;
  assert.equal((await api("ana", "PATCH", `/api/bots/${quiz}`, { name: "quiz-two" })).status, 200);
  assert.equal((await api("ana", "PUT", `/api/bots/${quiz}/secrets/QUIZ_KEY`, { value: "not-a-real-key", hosts: ["api.example.com"] })).status, 200);
  assert.equal((await api("ana", "POST", `/api/bots/${quiz}/bindings`, { guildId: GUILD, channelId: GENERAL })).status, 201);
  await db.query("insert into bot_channels (channel, guild, name) values ($1, $2, 'general') on conflict (channel) do update set name = 'general'", [GENERAL, GUILD]);
  const forBo = await invite(quiz, "bo");
  const forCy = await invite(quiz, "cy");
  assert.equal((await api("ana", "DELETE", `/api/bots/${quiz}/invites/${forCy.id}`)).status, 200);
  assert.equal((await api("bo", "POST", `/api/bot-invites/${forBo.token}/join`)).status, 200);
  assert.equal((await api("bo", "PATCH", `/api/bots/${quiz}`, { name: "raided" })).status, 200);
  // A server's settings by their labels (the live version's), else by key: none is released here.
  await changesVia("discord", () => recordChange(db, quiz, USERS.ana.id, "settings", { guild: GUILD, fields: ["welcome"], rights: "owner" }));
  // Cy, who manages a server it's in, changed its settings there.
  await recordChange(db, quiz, USERS.cy.id, "settings", { guild: GUILD, fields: ["prefix"], rights: "manager" });

  const ana = await api("ana", "GET", `/api/bots/${quiz}/history`);
  assert.equal(ana.status, 200);
  const shown = (page: { items: Array<{ by: { name: string | null; you: boolean; role: string | null } | null; via: string | null; kind: string; detail: unknown }> }) =>
    page.items.map(change => [change.kind, change.by && [change.by.name, change.by.you, change.by.role], change.via, change.detail]);
  assert.deepEqual(shown(ana.body), [
    ["settings", ["Cy", false, null], null, { server: "Test server", fields: ["prefix"], manager: true }],
    ["settings", ["Ana", true, "owner"], "discord", { server: "Test server", fields: ["welcome"] }],
    ["renamed", ["Bo", false, "editor"], "web", { name: { from: "quiz-two", to: "raided" } }],
    // The first join's "shared" isn't here: Bo's join says it.
    ["editor_joined", ["Bo", false, "editor"], "web", {}],
    ["invite_cancelled", ["Ana", true, "owner"], "web", { username: "cy" }],
    ["invite_made", ["Ana", true, "owner"], "web", { username: "cy" }],
    ["invite_made", ["Ana", true, "owner"], "web", { username: "bo" }],
    ["channel_added", ["Ana", true, "owner"], "web", { server: "Test server", channel: "general" }],
    ["secret_set", ["Ana", true, "owner"], "web", { secret: "QUIZ_KEY" }],
    ["renamed", ["Ana", true, "owner"], "web", { name: { from: "quiz", to: "quiz-two" } }],
    ["created", ["Ana", true, "owner"], "web", { name: "quiz" }],
  ]);
  assert.equal(ana.body.nextCursor, null);
  assert.deepEqual(ana.body.items[2].by, { name: "Bo", username: "bo", avatarUrl: null, you: false, role: "editor" });
  // No account, server, channel or invite id, nor a secret's hosts, anywhere in it.
  const ids = [...Object.values(USERS).map(user => user.id), GUILD, GENERAL, forBo.id, forCy.id, "api.example.com"];
  for (const id of ids) assert.equal(JSON.stringify(ana.body).includes(id), false, id);

  // Bo, an editor: the same changes, his own as his, without the owner's invites or the secret's name.
  const bo = await api("bo", "GET", `/api/bots/${quiz}/history`);
  assert.equal(bo.status, 200);
  assert.deepEqual(shown(bo.body).map(([kind, by, , detail]) => [kind, by, detail]), [
    ["settings", ["Cy", false, null], { server: "Test server", fields: ["prefix"], manager: true }],
    ["settings", ["Ana", false, "owner"], { server: "Test server", fields: ["welcome"] }],
    ["renamed", ["Bo", true, "editor"], { name: { from: "quiz-two", to: "raided" } }],
    ["editor_joined", ["Bo", true, "editor"], {}],
    ["channel_added", ["Ana", false, "owner"], { server: "Test server", channel: "general" }],
    ["secret_set", ["Ana", false, "owner"], {}],
    ["renamed", ["Ana", false, "owner"], { name: { from: "quiz", to: "quiz-two" } }],
    ["created", ["Ana", false, "owner"], { name: "quiz" }],
  ]);
  for (const id of ids) assert.equal(JSON.stringify(bo.body).includes(id), false, id);

  // Nobody else: Cy (whose invite was canceled), and anyone signed out, as for a bot that isn't there.
  assert.equal((await api("cy", "GET", `/api/bots/${quiz}/history`)).status, 404);
  assert.equal((await api("ana", "GET", "/api/bots/no-such-bot/history")).status, 404);
  assert.equal((await fetch(`${node.url}/api/bots/${quiz}/history`)).status, 401);
  assert.equal((await api("ana", "GET", `/api/bots/${quiz}/history?cursor=abc`)).status, 400);

  // Removed, Bo is named in Ana's change, and is no longer an editor in it; he no longer sees the history; the last
  // editor leaving unshares the bot, which isn't a change of its own here.
  assert.equal((await api("ana", "DELETE", `/api/bots/${quiz}/collaborators/${USERS.bo.id}`)).status, 204);
  const after = (await api("ana", "GET", `/api/bots/${quiz}/history`)).body;
  assert.deepEqual(shown(after)[0], ["editor_removed", ["Ana", true, "owner"], "web", { editor: { name: "Bo", username: "bo", avatarUrl: null, you: false, role: null } }]);
  assert.deepEqual(after.items.find((change: { kind: string }) => change.kind === "renamed").by.role, null);
  assert.equal(after.items.some((change: { kind: string }) => change.kind === "unshared"), false);
  assert.equal((await api("bo", "GET", `/api/bots/${quiz}/history`)).status, 404);
});

test("history: 50 a page, newest first, each page older than the last", async () => {
  const busy = (await api("ana", "POST", "/api/bots", { name: "busy", description: "Changes a lot" })).body.id as string;
  for (let n = 0; n < 60; n++) await recordChange(db, busy, USERS.ana.id, n % 2 ? "paused" : "resumed");
  const first = (await api("ana", "GET", `/api/bots/${busy}/history`)).body;
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  const second = (await api("ana", "GET", `/api/bots/${busy}/history?cursor=${first.nextCursor}`)).body;
  // 60 recorded and its "created": 61.
  assert.equal(second.items.length, 11);
  assert.equal(second.nextCursor, null);
  assert.equal(second.items.at(-1).kind, "created");
  const ids = [...first.items, ...second.items].map((change: { id: string }) => Number(change.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => b - a));
  assert.equal(new Set(ids).size, 61);
});

test("history: a server's settings by the live version's labels", { skip }, async () => {
  const shop = (await api("ana", "POST", "/api/bots", { name: "shop", description: "Sells things" })).body.id as string;
  assert.equal((await api("ana", "POST", `/api/bots/${shop}/release`, {})).status, 200);
  await db.query(`update bot_versions set manifest = jsonb_set(manifest, '{config}', $2::jsonb) where bot = $1`,
    [shop, JSON.stringify({ welcome: { type: "text", label: "Welcome message", default: "" } })]);
  await recordChange(db, shop, USERS.ana.id, "settings", { guild: GUILD, fields: ["welcome", "gone"], reset: true });
  const [latest] = (await api("ana", "GET", `/api/bots/${shop}/history`)).body.items;
  assert.deepEqual([latest.kind, latest.detail], ["settings", { server: "Test server", fields: ["Welcome message", "gone"], reset: true }]);
});

test("camel-builder's changes are its person's, and a shared bot's manager agent's are the person whose brief it works on", async () => {
  const made = await call("create_bot", { description: "Counts things", name: "tally" }, builders.ana);
  assert.equal(made.error, false, made.value);
  const tally = made.value.bot.id as string;
  const fixture = await managerFixture(db, camelRun, builders.ana, tally);
  const saved = await call("save", {}, fixture.identity, { run: fixture.request });
  await db.query("update manager_briefs set state = 'delivered' where id = $1", [fixture.request]);
  assert.equal(saved.error, false, saved.value);
  // Shared with Bo: his brief's save, by the manager agent, is his.
  const forBo = await invite(tally, "bo");
  assert.equal((await api("bo", "POST", `/api/bot-invites/${forBo.token}/join`)).status, 200);
  const sent = await call("work_on_bot", { bot: "tally", task: "Count reactions too." }, builders.bo, { run: runOf("bo", "count reactions") });
  assert.equal(sent.error, false, sent.value);
  const manager: Identity = { subject: USERS.ana.id, context: { builder: "manager", bot: tally }, agent: camelRun.agent(managerKey(publicUrl, tally))!.id };
  const managed = await call("save", {}, manager, { run: sent.value.brief });
  assert.equal(managed.error, false, managed.value);
  const rows = await changes(tally);
  const [ana, bo] = [USERS.ana.id, USERS.bo.id];
  assert.deepEqual(rows[0], ["created", ana, "camel-builder", { name: "tally" }]);
  const saves = rows.filter(([kind]) => kind === "code_saved");
  assert.deepEqual(saves.map(([, person, via]) => [person, via]), [[ana, "manager"], [bo, "manager"]]);
  const [, , , detail] = saves[0]! as [string, string, string, { hash: string; files: number }];
  assert.match(detail.hash, /^[0-9a-f]{12}$/);
  assert.ok(detail.files > 0);
});

test("recording: how is the nearest changesVia's, details stay small, and a failed write never fails the change", async () => {
  assert.equal(currentVia(), null);
  await recordChange(db, "b_unit", null, "released", { version: 3, templateUpdate: true });
  await changesVia("web", () => changesVia("discord", async () => {
    assert.equal(currentVia(), "discord");
    await recordChange(db, "b_unit", USERS.cy.id, "channel_removed", { guild: GUILD, all: true, note: "x".repeat(500), list: Array.from({ length: 50 }, (_, n) => n) });
  }));
  const [last, first] = await listChanges(db, { bot: "b_unit" });
  assert.deepEqual([first!.person, first!.via, first!.summary], [null, null, "version: 3; templateUpdate"]);
  assert.equal(last!.via, "discord");
  const detail = last!.detail as { note: string; list: number[] };
  assert.equal(detail.note.length, DETAIL_CHARS);
  assert.equal(detail.list.length, 20);
  assert.equal(summarize({ name: { from: "a", to: null } }), 'name: "a" → none');
  const failing = { query: async () => { throw new Error("database down"); } } as unknown as typeof db;
  await recordChange(failing, "b_unit", USERS.cy.id, "paused");
});

test("the transfer endpoints and history name both people through cancel, decline and accept", async () => {
  const made = await api("ana", "POST", "/api/bots", { name: "teatime", description: "Makes tea" });
  const bot = made.body.id as string, path = `/api/bots/${bot}/transfer`;
  const add = await invite(bot, "bo");
  assert.equal((await api("bo", "POST", `/api/bot-invites/${add.token}/join`)).status, 200);
  const listed = await fetch(`${node.url}/builder/mcp/v2`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${await camelRun.runtime.token(builders.ana, tools)}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const available = (await listed.json()).result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(available.includes("bot_page"));
  assert.ok(!available.some((name: string) => name.includes("transfer")));
  const send = async () => {
    const result = await api("ana", "POST", path, { to: USERS.bo.id, confirm: " @Bo " });
    assert.equal(result.status, 200);
    assert.equal(result.body.transfer.direction, "outgoing");
    return result.body.transfer.id as string;
  };
  await send();
  const link = `${publicUrl}/bots/${bot}?open=transfer`;
  for (const [who, direction] of [["ana", "outgoing"], ["bo", "incoming"]] as const) {
    const page = await call("bot_page", { bot, open: "transfer" }, builders[who]);
    assert.equal(page.value.page, link);
    assert.equal(page.value.editors.transfer.direction, direction);
    const list = await call("list_bots", {}, builders[who]);
    assert.equal(list.value.bots.find((b: { id: string }) => b.id === bot).transfer.direction, direction);
  }
  assert.equal((await api("ana", "DELETE", path)).status, 204);
  const declined = await send();
  assert.equal((await api("bo", "POST", path + "/decline", { id: declined })).status, 204);
  const accepted = await send();
  assert.equal((await api("cy", "POST", path + "/accept", { id: accepted })).body.error.code, "transfer_ended");
  const result = await api("bo", "POST", path + "/accept", { id: accepted });
  assert.equal(result.status, 200);
  assert.deepEqual([result.body.bot.id, result.body.bot.sharing.role, result.body.bot.sharing.transfer], [bot, "owner", null]);
  const history = await api("ana", "GET", `/api/bots/${bot}/history`);
  const rows = history.body.items.filter((item: { kind: string }) => item.kind.startsWith("transfer_") || item.kind === "owner_changed");
  assert.deepEqual(rows.map((item: { kind: string; detail: { editor: { name: string } } }) => [item.kind, item.detail.editor.name]), [
    ["owner_changed", "Ana"], ["transfer_sent", "Bo"], ["transfer_declined", "Ana"], ["transfer_sent", "Bo"],
    ["transfer_cancelled", "Bo"], ["transfer_sent", "Bo"],
  ]);
  assert.deepEqual((await changes(bot)).filter(([kind]) => kind === "transfer_sent").map(([, , via]) => via), ["web", "web", "web"]);
  assert.deepEqual((await changes(bot)).at(-1), ["owner_changed", USERS.bo.id, "web", { editor: USERS.ana.id, from: USERS.ana.id, to: USERS.bo.id }]);
});
