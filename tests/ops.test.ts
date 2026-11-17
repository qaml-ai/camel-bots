// Operations (src/ops; docs/operations/observability.md): the operator API at /ops/ answers only the operator's bearer
// token (and is not there without one), and never answers tokens, client secrets, sessions or people's messages unless
// asked for the builder's messages (which is recorded); the watcher opens one finding per issue with its class, emails
// a platform fault once, and on resolution if its opening was emailed, and puts everything else in the daily digest only. A real node
// on Postgres, with Discord and camelRun faked (tests/camelrun.ts).
import { FREE_TIER } from "../src/shared/free-tier.ts";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CamelRun, CamelRunError } from "../src/app/camelrun.ts";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import { BACKFILL_KEY, backfillBuilderHistory, type BackfillResult } from "../src/ops/activity.ts";
import { opsAuthorized, opsHandler } from "../src/ops/api.ts";
import { routeOf } from "../src/ops/events.ts";
import { builderTurns, USAGE_SQL } from "../src/ops/queries.ts";
import { CHECK_CLASS, camelRunBusy, camelRunSpend, classOf, detect, digest, fixFor, guilds, hiddenChannels, notify, reach, reconcile, refreshExternal, sendDigest, signupsQuiet, similarKey, type Finding } from "../src/ops/watcher.ts";
import { TEST_SERVER_KINDS } from "../src/app/test-server-counts.ts";
import { OPS_MCP_USERS } from "../src/ops/mcp.ts";
import { DM_KINDS, MADE_WITH_GATE_SQL, MADE_WITH_LINE } from "../src/discord/index.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { channelVisibility } from "../src/discord/visibility.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const ANA = { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null };
const publicUrl = "https://bots.example";
const TOKEN = "ops-token-of-the-operator-0123456789abcdef";
// Things that must never come out of /ops/ by default.
const SECRETS = {
  botToken: "MTIzNDU2Nzg5MDEyMzQ1Njc4.GhIjKl.abcdefghijklmnopqrstuvwxyz0123456789AB",
  sealed: "SEALED-TOKEN-CIPHERTEXT",
  clientSecret: "CLIENT-SECRET-VALUE",
  prompt: "PRIVATE-PROMPT-TEXT",
  reply: "PRIVATE-REPLY-TEXT",
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: "token-ana", refresh_token: "refresh-ana", expires_in: 3600 } };
  if (req.path === "/users/@me" && req.headers.authorization === "Bearer token-ana") return { body: ANA };
  if (req.path === "/users/@me/guilds") return { body: [{ id: GUILD, name: "Test server", icon: null, owner: true, permissions: "8" }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const sent: OutgoingMail[] = [];
const mail = { mailer: { async send(message: OutgoingMail) { sent.push(message); } }, from: "camel-bots@mail.example.com", to: ["support@example.com"] };
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "ops-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s",
  pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { token: TOKEN, watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const ops = (path: string, token: string | null = TOKEN, init: RequestInit = {}) =>
  fetch(`${node.url}/ops/${path}`, { ...init, headers: { ...(token !== null ? { authorization: `Bearer ${token}` } : {}), ...init.headers } });

// Ana signs in, and her camel-builder chat opens (its agent made in camelRun).
const cookie = await signIn(node.url, "ana");
const session = await (await fetch(`${node.url}/api/builder/session`, { method: "POST", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl } })).json() as { agentId: string };

// A bot of hers under her own app, with a failing event whose error holds a bot token.
await db.query("insert into discord_bots (bot, name, manifest, app) values ('b0123456789abcdef', 'mochi', $1, null)",
  [JSON.stringify({ commands: [{ name: "roll", description: "Roll" }], agents: { helper: { instructions: "SECRET INSTRUCTIONS", model: "fast" } } })]);
await db.query("insert into app_bots (bot, owner) values ('b0123456789abcdef', $1)", [ANA.id]);
await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, client_secret)
  values ('600000000000000001', $1, '600000000000000002', 'Mochi App', 'ab', $2, 'needs_token', $3)`, [ANA.id, SECRETS.sealed, SECRETS.clientSecret]);
await db.query("update discord_bots set app = '600000000000000001' where bot = 'b0123456789abcdef'");
await db.query(`insert into bot_events (bot, version, kind, ok, error, wall_ms, node) values ('b0123456789abcdef', 1, 'message', false, $1, 5, 'ops-node')`,
  [`TypeError: x is undefined (with ${SECRETS.botToken})`]);
await db.query("insert into ops_events (kind, subject) values ('builder_send', $1)", [ANA.id]);
// And as builder_daily counted it (Builder.admit), from the web today.
await db.query("insert into builder_daily (owner, day, source, messages) values ($1, (now() at time zone 'utc')::date, 'web', 1)", [ANA.id]);
camelRun.agent(session.agentId)!.history = [
  { role: "user", content: [{ type: "text", text: SECRETS.prompt }], timestamp: Date.now() - 10_000 },
  { role: "assistant", content: [{ type: "toolCall", name: "list_bots", arguments: {} }], stopReason: "toolUse", usage: { cost: { total: 0.01 } }, timestamp: Date.now() - 8_000 },
  { role: "toolResult", toolName: "list_bots", isError: true, content: [{ type: "text", text: "camelRun didn't answer" }], timestamp: Date.now() - 7_000 },
  { role: "assistant", content: [{ type: "text", text: SECRETS.reply }], stopReason: "stop", usage: { cost: { total: 0.02 } }, timestamp: Date.now() - 5_000 },
];

test("the operator API answers only the operator's token, compared in constant time, and is not there without one", async () => {
  assert.equal((await ops("users", null)).status, 401);
  assert.equal((await ops("users", "wrong")).status, 401);
  assert.equal((await ops("users", `${TOKEN}x`)).status, 401);
  assert.equal((await ops("users", "")).status, 401);
  assert.equal((await ops("users", TOKEN.slice(0, -1) + "X")).status, 401);
  assert.equal((await ops("users")).status, 200);
  // Read-only.
  assert.equal((await ops("users", TOKEN, { method: "POST" })).status, 405);
  // A signed-in user's cookie is not the operator.
  assert.equal((await fetch(`${node.url}/ops/users`, { headers: { cookie } })).status, 401);
  // /ops itself is the team's dashboard page (the web app's), not the operator API.
  const page = await fetch(`${node.url}/ops`);
  assert.notEqual(page.status, 401);
  assert.doesNotMatch(await page.text(), /unauthorized/);
  assert.equal(opsAuthorized(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(opsAuthorized(`bearer ${TOKEN}`, TOKEN), false);
  assert.equal(opsAuthorized(null, TOKEN), false);
  // Without OPS_TOKEN, /ops/ is not served at all.
  const off = opsHandler({ db });
  assert.equal(await off(new Request("http://x/ops/users", { headers: { authorization: `Bearer ${TOKEN}` } })), null);
});

test("templates: which bots hold copies, and whether those bots are in a server and failing", async () => {
  // Ana's bot got the core module, and is in one server of 40 people; its failing event is already seeded above.
  await db.query("insert into bot_template_files (bot, path, hash, version) values ('b0123456789abcdef', 'lib/core/index.ts', 'hash', 3) on conflict do nothing");
  await db.query("insert into app_guilds (app, guild, name, installed, member_count) values ('600000000000000001', 'guild-tmpl', 'Template server', true, 40) on conflict do nothing");
  const response = await ops("templates");
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.template.bots, 1);
  assert.equal(body.template.installed, 1);
  assert.equal(body.template.guilds, 1);
  assert.equal(body.template.members, 40);
  assert.equal(body.template.failed, 1, "the failing event seeded above");
  // The same figures for every other app are beside it: comparing the cohorts is the point.
  assert.ok(Array.isArray(body.bots) && body.bots[0].bot === "b0123456789abcdef");
  assert.equal(body.bots[0].version, 3);
  assert.deepEqual(body.versions, [{ version: 3, bots: 1, files: 1 }]);
  assert.equal(body.others.bots + body.template.bots, 1, "one app in this node, which holds a copy");
});

test("a node says the made-with line it adds as it starts (node_started's madeWith), so its own line is never held back", async () => {
  // Without it, every node of this release would count as one from before, and own apps would get the line before for
  // good (src/discord/apps.ts, MADE_WITH_GATE_SQL).
  const { rows: [started] } = await db.query("select detail from ops_events where kind = 'node_started' and node = 'ops-node' order by at desc limit 1");
  assert.equal(started?.detail.madeWith, MADE_WITH_LINE);
  const { rows: [live] } = await db.query("select count(*)::int as n from nodes where node = 'ops-node' and expires_at > now()");
  assert.equal(live.n, 1, "it is a live node, so the gate reads its start");
  assert.equal((await db.query(MADE_WITH_GATE_SQL, [MADE_WITH_LINE])).rows[0].older, false);
});

test("every command answers metadata, never tokens, secrets, sessions or messages", async () => {
  const bodies: Record<string, any> = {};
  for (const path of ["users", "bots/mochi", "bots/b0123456789abcdef", "errors?since=1h", "apps", "signups?since=24h", "builder/Ana", `builder/${ANA.id}`, "inbox", "health", "findings"]) {
    const response = await ops(path);
    assert.equal(response.status, 200, path);
    const text = await response.text();
    for (const [what, secret] of Object.entries(SECRETS)) assert.ok(!text.includes(secret), `${path} leaked ${what}`);
    assert.ok(!text.includes("SECRET INSTRUCTIONS"), `${path} leaked agent instructions`);
    assert.ok(!text.includes("token-ana") && !text.includes("refresh-ana"), `${path} leaked Discord tokens`);
    bodies[path] = JSON.parse(text);
  }
  const [user] = bodies.users.users;
  assert.equal(user.id, ANA.id);
  assert.equal(user.bots, 1);
  assert.equal(user.builderMessages, 1);
  // Its one event failed: no use, nothing heard.
  assert.deepEqual([user.used24h, user.failed24h, user.heard24h], [0, 1, 0]);
  assert.ok(user.lastSeenAt, "signing in counts as being seen");
  assert.deepEqual(user.apps.map((app: any) => app.status), ["needs_token"]);
  const { bot } = bodies["bots/mochi"];
  assert.deepEqual(bot.manifest, { commands: ["roll"], schedules: [], agents: ["helper"], tools: [] });
  assert.equal(bot.app.status, "needs_token");
  assert.deepEqual(bot.last24h, { used: 0, quiet: 0, failed: 1, heard: 0 });
  assert.match(bot.events[0].error, /TypeError: x is undefined \(with \[token removed\]\)/);
  assert.equal(bodies["errors?since=1h"].handlers[0].count, 1);
  const builder = bodies["builder/Ana"];
  assert.equal(builder.content, false);
  assert.deepEqual([builder.sends.total, builder.sends.lastDay], [1, new Date().toISOString().slice(0, 10)]);
  assert.equal(builder.turns.length, 1);
  assert.deepEqual(builder.turns[0].tools, [{ name: "list_bots", error: "camelRun didn't answer" }]);
  assert.equal(builder.turns[0].costUsd, 0.03);
  assert.equal(builder.turns[0].prompt, undefined);
  assert.equal(bodies["signups?since=24h"].funnel.signups, 1);
  assert.equal(bodies["signups?since=24h"].users[0].firstBuilderDay, new Date().toISOString().slice(0, 10));
  assert.ok(bodies["signups?since=24h"].users[0].firstBuilderAt, "ops_events still has the first message's time");
  assert.equal(bodies.health.nodes[0].node, "ops-node");
  assert.equal((await ops("bots/nobody")).status, 404);
  assert.equal((await ops("errors?since=forever")).status, 400);
});

test("the create flow's steps: POST /api/me/create-flow records the step, and signups shows the furthest", async () => {
  const send = (body: unknown, headers: Record<string, string> = { cookie }) =>
    fetch(`${node.url}/api/me/create-flow`, { method: "POST", headers: { ...headers, "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert.equal((await send({ step: "app" }, {})).status, 401);
  assert.equal((await send({ step: "teleport" })).status, 400);
  assert.equal((await send({ step: "name" })).status, 204);
  assert.equal((await send({ step: "describe" })).status, 204);
  // With the start screen it opened on (`/new?for=voice`): a slug, never other text.
  assert.equal((await send({ step: "app", startScreen: "voice" })).status, 204);
  for (const bad of ["", "Voice", "a b", "<b>", "x".repeat(33)]) assert.equal((await send({ step: "app", startScreen: bad })).status, 400, bad);
  // The chip clicked, by its label: which ideas get used, and which nobody picks. Text, never a slug.
  assert.equal((await send({ step: "describe", startScreen: "voice", idea: "Voice chat bot" })).status, 204);
  for (const bad of ["", "x".repeat(31)]) assert.equal((await send({ step: "describe", idea: bad })).status, 400, bad);
  // Recorded without waiting: give it a moment.
  for (let i = 0; i < 50 && (await db.query("select 1 from ops_events where kind = 'create_flow_step' and subject = $1", [ANA.id])).rowCount! < 4; i++) await new Promise(done => setTimeout(done, 20));
  const { rows } = await db.query("select detail from ops_events where kind = 'create_flow_step' and subject = $1 order by id", [ANA.id]);
  // Each is written after its 204 (src/api/auth.ts, not awaited), so two in a row can land in either order.
  assert.deepEqual(rows.map(row => JSON.stringify(row.detail)).sort(), ['{"idea":"Voice chat bot","step":"describe","startScreen":"voice"}', '{"step":"app","startScreen":"voice"}', '{"step":"describe"}', '{"step":"name"}']);
  const body = await (await ops("signups?since=24h")).json() as any;
  assert.equal(body.users.find((user: any) => user.id === ANA.id).flowStep, "name");
});

test("budget: a person's daily AI budget for each bot, everyone's or their own, set by POST and recorded", async () => {
  const post = (body: unknown) => ops("budget", TOKEN, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const read = async () => (await ops(`budget/${ANA.id}`)).json();
  let body = await read();
  assert.deepEqual({ ownUsd: body.ownUsd, defaultUsd: body.defaultUsd, dailyUsd: body.dailyUsd }, { ownUsd: null, defaultUsd: FREE_TIER.botDailyUsd, dailyUsd: FREE_TIER.botDailyUsd });
  assert.deepEqual(body.bots, [{ id: "b0123456789abcdef", name: "mochi", spentTodayUsd: 0 }]);

  const set = await post({ user: "Ana", usd: 2, author: "illiana" });
  assert.equal(set.status, 200);
  body = await set.json();
  assert.deepEqual({ user: body.user.id, ownUsd: body.ownUsd, dailyUsd: body.dailyUsd }, { user: ANA.id, ownUsd: 2, dailyUsd: 2 });
  assert.equal(Number((await db.query("select ai_daily_usd from users where id = $1", [ANA.id])).rows[0].ai_daily_usd), 2);
  const { rows: [event] } = await db.query("select detail from ops_events where kind = 'ai_budget_set' and subject = $1 order by id desc limit 1", [ANA.id]);
  assert.deepEqual(event.detail, { usd: 2, before: null, author: "illiana" });

  // Back to everyone's.
  body = await (await post({ user: ANA.id, usd: null, author: "illiana" })).json();
  assert.deepEqual({ ownUsd: body.ownUsd, dailyUsd: body.dailyUsd }, { ownUsd: null, dailyUsd: FREE_TIER.botDailyUsd });
  const { rows: [cleared] } = await db.query("select detail from ops_events where kind = 'ai_budget_set' and subject = $1 order by id desc limit 1", [ANA.id]);
  assert.deepEqual(cleared.detail, { usd: null, before: 2, author: "illiana" });

  // Refused: not a number, nothing or too much, nobody, no author; and only with the operator's token.
  for (const bad of [{ user: "Ana", usd: "2", author: "x" }, { user: "Ana", usd: 0, author: "x" }, { user: "Ana", usd: 51, author: "x" }, { user: "Ana", usd: 2 }]) {
    assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await post({ user: "nobody", usd: 2, author: "x" })).status, 404);
  assert.equal((await ops("budget", "wrong", { method: "POST", body: JSON.stringify({ user: "Ana", usd: 2, author: "x" }) })).status, 401);
  assert.equal((await ops("budget/nobody")).status, 404);
  assert.equal((await db.query("select ai_daily_usd from users where id = $1", [ANA.id])).rows[0].ai_daily_usd, null);
});

test("the builder's messages come only with content=1, and each such read is recorded", async () => {
  const before = (await db.query("select count(*)::int as n from ops_events where kind = 'ops_content_read'")).rows[0].n;
  const body = await (await ops(`builder/${ANA.id}?content=1&reason=${encodeURIComponent("her bug report")}`)).json() as any;
  assert.equal(body.turns[0].prompt, SECRETS.prompt);
  assert.equal(body.turns[0].reply, SECRETS.reply);
  const { rows } = await db.query("select subject, detail from ops_events where kind = 'ops_content_read' order by id");
  assert.equal(rows.length, before + 1);
  assert.deepEqual(rows.at(-1), { subject: ANA.id, detail: { reason: "her bug report" } });
});

test("a turn's summary: tools, errors, time and cost, and text only when asked", () => {
  const turns = builderTurns([
    { role: "user", content: "hi", timestamp: 1_000 },
    { role: "assistant", content: [{ type: "text", text: "on it" }], stopReason: "error", errorMessage: "overloaded", usage: { cost: { total: 0.5 } }, timestamp: 4_500 },
    { role: "user", content: "again", timestamp: 10_000 },
  ], false);
  assert.deepEqual(turns[0], { at: new Date(1_000).toISOString(), seconds: 3.5, tools: [], stop: "error", error: "overloaded", costUsd: 0.5 });
  assert.equal(turns.length, 2);
  assert.equal(routeOf("/api/bots/b0123456789abcdef/versions/12/files"), "/api/bots/:id/versions/:id/files");
});

test("USAGE_SQL: one bucket per event; quiet work (worked, nothing people see) apart from use people see", async () => {
  // [kind, ok, acted, worked] and its bucket.
  const cases: Array<[string, boolean, boolean | null, boolean | null, string]> = [
    // A failure is a failure, whatever it did; an agent's turn and its tool calls are AI work.
    ["message", false, true, true, "failed"], ["schedule", false, false, true, "failed"],
    ["agent", true, false, true, "ai"], ["tool", true, null, null, "ai"],
    // A person chose to use the bot: used, whatever it then did.
    ["command", true, false, false, "used"], ["command", true, false, true, "used"], ["interaction", true, null, null, "used"],
    // Something people see, saved or not.
    ["message", true, true, false, "used"], ["reaction", true, true, true, "used"], ["schedule", true, true, null, "used"],
    // Nothing people see, but work: saved data, an outside call, AI, a schedule set.
    ["message", true, false, true, "quiet"], ["reaction", true, false, true, "quiet"], ["member", true, false, true, "quiet"],
    ["schedule", true, false, true, "quiet"], ["something-new", true, false, true, "quiet"],
    // Nothing at all; or from a node that recorded acted but not yet worked.
    ["message", true, false, false, "heard"], ["member", true, false, false, "heard"], ["schedule", true, false, null, "heard"],
    // From before acted was recorded.
    ["message", true, null, null, "untracked"], ["schedule", true, null, null, "untracked"],
  ];
  const { rows } = await db.query(`select ${USAGE_SQL("e")} as usage from jsonb_to_recordset($1::jsonb) as e(i int, kind text, ok boolean, acted boolean, worked boolean) order by e.i`,
    [JSON.stringify(cases.map(([kind, ok, acted, worked], i) => ({ i, kind, ok, acted, worked })))]);
  assert.deepEqual(rows.map(row => row.usage), cases.map(entry => entry[4]));
});

test("the watcher emails platform faults once, resolves long incidents, and suppresses quick reopens", async () => {
  sent.length = 0;
  // Ana's own app needs a token: found, and found again next round (one finding), a user fault: never emailed alone.
  const appStatus = async () => (await detect(db)).filter(finding => finding.key.startsWith("app_status:"));
  const first = await appStatus();
  assert.ok(first.some(finding => finding.key === "app_status:600000000000000001"));
  assert.equal((await reconcile(db, first)).opened.length, first.length);
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 });
  const again = await appStatus();
  assert.equal((await reconcile(db, again)).opened.length, 0);
  const { rows: open } = await db.query("select count(*)::int as n, min(class) as class, bool_or(emailed_at is not null) as emailed from ops_findings where key = 'app_status:600000000000000001'");
  assert.deepEqual(open[0], { n: 1, class: "user_fault", emailed: false });
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected' where application_id = '600000000000000001'");
  assert.deepEqual(await appStatus(), []);
  assert.equal((await reconcile(db, [], 0)).resolved.some(finding => finding.key === "app_status:600000000000000001"), true);
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 }, "nor its resolving");
  assert.equal(sent.length, 0);

  // A platform fault: emailed once, still open next round with nothing more, then one "resolved" email.
  const fault: Finding = { key: "http_5xx:test", check: "http_5xx", severity: "warn", summary: "API: 7 5xx responses in 10 min" };
  assert.equal((await reconcile(db, [fault])).opened.length, 1);
  assert.equal((await notify(db, mail)).opened, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /\[camel-bots ops\] API: 7 5xx/);
  assert.ok(!JSON.stringify(sent).includes(SECRETS.botToken));
  assert.equal((await reconcile(db, [fault])).opened.length, 0);
  assert.equal((await notify(db, mail)).opened, 0);
  assert.equal((await reconcile(db, [])).resolved.length, 0, "within RESOLVE_MS of last seen");
  await db.query("update ops_findings set opened_at = now() - interval '61 minutes' where key = 'http_5xx:test'");
  assert.equal((await reconcile(db, [], 0)).resolved.some(finding => finding.key === "http_5xx:test"), true);
  assert.equal((await notify(db, mail)).resolved, 1);
  assert.match(sent[1].subject, /resolved/);
  assert.equal((await notify(db, mail)).resolved, 0);
  // Broken again: a new finding, but no email within the cooldown.
  await reconcile(db, [fault]);
  await notify(db, mail);
  assert.equal(sent.length, 2);
  await reconcile(db, [], 0);
  await notify(db, mail);

  // A user fault the runtime turns out to cause (bot_failures, reason host) becomes a platform fault while open: emailed then.
  sent.length = 0;
  const handler: Finding = { key: "bot_failures:test", check: "bot_failures", severity: "warn", summary: "@x: 5 of 6 events failed" };
  await reconcile(db, [handler]);
  assert.equal((await notify(db, mail)).opened, 0);
  await reconcile(db, [{ ...handler, class: "platform_fault" }]);
  assert.equal((await notify(db, mail)).opened, 1);
  await reconcile(db, [{ ...handler }]);
  const { rows: [kept] } = await db.query("select class from ops_findings where key = 'bot_failures:test' and resolved_at is null");
  assert.equal(kept.class, "platform_fault", "not lowered while open");
  await reconcile(db, [], 0);
  await notify(db, mail);
  await db.query("delete from ops_findings where key in ('http_5xx:test', 'bot_failures:test')");
  await db.query("update discord_apps set status = 'needs_token' where application_id = '600000000000000001'");
});

test("#198: the inbox's drops of a bot whose own app is down are its app's problem (app_status), not a platform fault; shared-app drops are counted", async () => {
  // As on 2026-10-14: Discord refused one bot's own token (4004: needs_token), and its 5-minute schedule was retried 20
  // times and given up on, again and again. Ana's app is needs_token here, so her bot is that bot.
  const keys: string[] = [];
  // Due in an hour: the test's node sweeps the inbox, and would otherwise take a pending row and finish it mid-test.
  const row = async (key: string, bot: string, given: boolean) => {
    keys.push(key);
    await db.query(`insert into event_inbox (key, events, attempts, due_at, done_at, dropped) values ($1, $2, $3, now() + interval '1 hour', case when $4 then now() end, case when $4 then 'out of attempts' end)`,
      [key, JSON.stringify([{ kind: "schedule", bot, name: "takt", guild: null, channel: null, user: null }]), given ? 21 : 7, given]);
  };
  for (let n = 0; n < 6; n++) await row(`schedule:b0123456789abcdef:takt:${1_760_400_000_000 + n * 300_000}`, "b0123456789abcdef", true);
  await row("schedule:b0123456789abcdef:takt:1760401800000", "b0123456789abcdef", false);
  const inbox = async () => (await detect(db)).filter(finding => finding.check.startsWith("inbox_"));
  assert.deepEqual(await inbox(), [], "no inbox finding: not ours");
  const app = (await detect(db)).find(finding => finding.key === "app_status:600000000000000001")!;
  assert.deepEqual([app.check, classOf(app), app.detail?.status], ["app_status", "user_fault", "needs_token"], "the app's own finding is the owner's, as it was");

  // A single bot on the shared app is counted, and one stray drop is still ours to page on.
  await row("schedule:bshared000000000001:tick:1760400000000", "bshared000000000001", true);
  await row("app:600000000000000777:MESSAGE_CREATE:1", "bshared000000000002", false);
  const found = await inbox();
  assert.deepEqual(found.map(finding => [finding.key, finding.severity, classOf(finding)]), [["inbox:retries", "warn", "platform_fault"], ["inbox:dropped", "critical", "platform_fault"]]);
  assert.deepEqual(found.map(finding => finding.detail), [{ retrying: 1, maxAttempts: 7, oldest: found[0]!.detail!.oldest, ownAppDown: 7 }, { dropped: 1, ownAppDown: 7 }]);
  await db.query("delete from event_inbox where key = any($1)", [keys]);
});

test("inbox concentration names a hot bot; spread or a threshold-sized remainder still pages", async () => {
  await db.query("insert into discord_bots (bot, name, manifest) values ('inbox-hot', 'anti-raid', '{}')");
  const findings = async () => (await detect(db)).filter(f => f.check === "inbox_backlog" || f.check === "inbox_dropped");
  const seed = async (hot: number, other: number, dropped = false, mixed = false) => {
    await db.query("delete from event_inbox where key like 'concentration:%'");
    // A live session holds these rows, as in the raid: the background sweep must leave them alone.
    await db.query(`insert into event_inbox (key, events, node, session, created_at, done_at, dropped)
      select 'concentration:' || n, case when $4 then '[{"bot":"inbox-hot"},{"bot":"inbox-other"}]'::jsonb
        else jsonb_build_array(jsonb_build_object('bot', case when n <= $1 then 'inbox-hot' else 'inbox-other' end)) end,
        node, session, now() - interval '3 minutes', case when $3 then now() end, case when $3 then 'expired' end
      from nodes cross join generate_series(1, $1::int + $2::int) n where node = 'ops-node'`, [hot, other, dropped, mixed]);
  };
  try {
    await seed(80, 19);
    let found = await findings();
    assert.equal(found.length, 1);
    assert.deepEqual([found[0].key, found[0].severity, classOf(found[0])], ["inbox:backlog:inbox-hot", "warn", "product_signal"]);
    assert.match(found[0].summary, /@anti-raid: 80 events/);
    assert.equal(found[0].detail?.remainder, 19);
    assert.equal(found[0].confirmMs, 5 * 60_000);
    await seed(76, 19); // Exactly 80%.
    assert.equal((await findings())[0].key, "inbox:backlog:inbox-hot");
    await seed(75, 19); // Under 80%, even though the remainder is below 20.
    assert.equal((await findings())[0].key, "inbox:backlog");
    await seed(80, 20); // Exactly 80%, but the remainder reaches the platform threshold.
    found = await findings();
    assert.deepEqual([found[0].key, found[0].severity, classOf(found[0])], ["inbox:backlog", "critical", "platform_fault"]);
    await seed(10, 10);
    assert.equal((await findings())[0].key, "inbox:backlog");
    await seed(20, 0, false, true);
    assert.equal((await findings())[0].key, "inbox:backlog", "multi-bot rows cannot be attributed to one bot");
    await seed(10, 0, true);
    assert.equal((await findings())[0].key, "inbox:dropped", "under the flood floor, a bot's drops still page");
    await seed(25, 0, true);
    found = await findings();
    assert.deepEqual([found[0].key, found[0].severity, classOf(found[0])], ["inbox:dropped:inbox-hot", "warn", "product_signal"]);
    assert.match(found[0].summary, /@anti-raid: 25 events/);
    await seed(25, 1, true);
    found = await findings();
    assert.deepEqual([found[0].key, found[0].severity, classOf(found[0])], ["inbox:dropped", "critical", "platform_fault"]);
  } finally {
    await db.query("delete from event_inbox where key like 'concentration:%'");
    await db.query("delete from discord_bots where bot = 'inbox-hot'");
  }
});

test("every check has a class; a finding's own class wins; bot failures the runtime caused are a platform fault", async () => {
  const source = readFileSync(new URL("../src/ops/watcher.ts", import.meta.url), "utf8");
  const checks = new Set([...source.matchAll(/check: "([a-z0-9_]+)"/g)].map(match => match[1]));
  assert.ok(checks.size >= 15, [...checks].join());
  for (const check of checks) assert.ok(CHECK_CLASS[check], `${check} has no class in CHECK_CLASS`);
  assert.deepEqual(
    ["gateway", "gateway_missing", "inbox_backlog", "inbox_dropped", "http_5xx", "camelrun_spend"].map(check => classOf({ check })),
    Array(6).fill("platform_fault"));
  assert.deepEqual(["bot_failures", "app_status", "mass_moderation"].map(check => classOf({ check })), Array(3).fill("user_fault"));
  assert.deepEqual(["funnel_drop", "builder_budget", "builder_refusals"].map(check => classOf({ check })), Array(3).fill("product_signal"));
  assert.equal(classOf({ check: "silent_bot" }), "quiet");
  assert.equal(classOf({ check: "camelrun_spend", class: "product_signal" }), "product_signal");
  assert.equal(classOf({ check: "not_a_check_yet" }), "product_signal", "an unknown check is never emailed alone");

  // 5 failures of 6 events: the handler's (code) is the owner's; the runtime's (host) is ours.
  const insert = (bot: string, reason: string, n: number) => db.query(`
    insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node) select $1, 1, 'command', false, $2, 'boom', 5, 'ops-node' from generate_series(1, $3)`, [bot, reason, n]);
  await insert("b00000000000c0de", "code", 5);
  await insert("b00000000000b057", "host", 5);
  const found = (await detect(db)).filter(finding => finding.check === "bot_failures" && /c0de|b057/.test(finding.key));
  assert.deepEqual(found.map(finding => [finding.key, classOf(finding)]).sort(), [["bot_failures:b00000000000b057", "platform_fault"], ["bot_failures:b00000000000c0de", "user_fault"]]);
  await db.query("delete from bot_events where bot in ('b00000000000c0de', 'b00000000000b057')");
});

test("a one-off finding opens once ever and closes quietly; a platform fault to confirm waits before its email", async () => {
  sent.length = 0;
  const once: Finding = { key: "budget:test:2026-10-10", check: "builder_budget", severity: "warn", summary: "hit the budget", once: true };
  assert.equal((await reconcile(db, [once])).opened.length, 1);
  assert.equal((await notify(db, mail)).opened, 0, "a product signal: the digest's");
  await reconcile(db, [], 0);
  assert.equal((await reconcile(db, [once])).opened.length, 0, "never opened twice");
  await notify(db, mail);
  assert.ok(!sent.some(message => /resolved/.test(message.subject) && message.text.includes("hit the budget")), "closed quietly");

  const slow: Finding = { key: "inbox:test", check: "inbox_backlog", severity: "critical", summary: "backlog", confirmMs: 60_000 };
  sent.length = 0;
  await reconcile(db, [slow]);
  assert.equal((await notify(db, mail)).opened, 0, "not yet");
  // Gone before it lasted: resolved, and never emailed either way.
  await reconcile(db, [], 0);
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 });
  await db.query("update ops_findings set notify_after = now() where key = 'inbox:test'");
  assert.deepEqual(await notify(db, mail), { opened: 0, resolved: 0 });

  const findings = await (await ops("findings")).json() as any;
  assert.ok(findings.findings.some((finding: any) => finding.key === "budget:test:2026-10-10" && finding.resolvedAt));
});

test("failure spikes, 5xx and the funnel are found; the daily digest is sent once a day", async () => {
  for (let i = 0; i < 6; i++) {
    await db.query("insert into bot_events (bot, version, kind, ok, error, wall_ms, node) values ('b0123456789abcdef', 1, 'command', false, 'boom', 5, 'ops-node')");
  }
  for (let i = 0; i < 5; i++) {
    await db.query(`insert into ops_events (kind, detail) values ('http_5xx', '{"method":"GET","route":"/api/bots/:id","status":500}')`);
  }
  // Signed up on the website (its Discord @handle recorded), with that sign-in on record.
  await db.query("insert into users (id, name, username, created_at) values ('300000000000000099', 'Quiet', 'quiet', now() - interval '45 minutes')");
  await db.query(`insert into ops_events (kind, subject, detail) values ('signin_completed', '300000000000000099', '{"isNew":true,"ref":null,"to":"app"}')`);
  await db.query(`insert into ops_events (kind, subject, detail) values ('builder_budget', '300000000000000099', '{"dailyUsd":50}')`);
  // The create flow's steps it reached: the furthest known one counts, in the flow's order, not the latest.
  for (const step of ["app", "describe", "teleport"]) {
    await db.query("insert into ops_events (kind, subject, detail) values ('create_flow_step', '300000000000000099', $1)", [JSON.stringify({ step })]);
  }
  // Builder use from Discord DMs or the ChatGPT app counts as much as from the web.
  await db.query("insert into users (id, name, created_at) values ('300000000000000097', 'Dm', now() - interval '45 minutes'), ('300000000000000098', 'Mcp', now() - interval '45 minutes')");
  await db.query("insert into builder_dm_turns (id, owner, agent, channel, request, state) values ('dm_x', '300000000000000097', 'agent-dm', '700000000000000001', 'dm_x', 'ended')");
  await db.query("insert into builder_sends (owner) values ('300000000000000098')");
  const found = await detect(db);
  const keys = found.map(finding => finding.key);
  assert.ok(keys.includes("bot_failures:b0123456789abcdef"), keys.join());
  assert.ok(keys.includes("http_5xx"), keys.join());
  assert.ok(keys.includes("funnel:300000000000000099"), keys.join());
  const drop = found.find(finding => finding.key === "funnel:300000000000000099")!;
  assert.equal(drop.summary, "New user Quiet has not built anything 30 min after signing up; stopped at the create flow's app step");
  assert.equal(drop.detail?.flowStep, "app");
  assert.ok(!keys.includes(`funnel:${ANA.id}`), "Ana built");
  assert.equal(found.find(finding => finding.check === "builder_budget")?.summary, "Quiet hit today's camel-builder budget ($50)");
  assert.ok(!keys.includes("funnel:300000000000000097"), "built in DMs");
  assert.ok(!keys.includes("funnel:300000000000000098"), "built from the ChatGPT app");

  // Use and chatter apart: a reply, a message saved without a reply (quiet use, counted as used too), the agent turn it
  // started, a message and a schedule only heard, one message from before acted was recorded; with the 7 failures, they
  // add up to every event.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, acted, worked) values
    ('b0123456789abcdef', 1, 'message', true, 5, 'ops-node', true, false), ('b0123456789abcdef', 1, 'message', true, 5, 'ops-node', false, true),
    ('b0123456789abcdef', 1, 'agent', true, 5, 'ops-node', false, false),
    ('b0123456789abcdef', 1, 'message', true, 5, 'ops-node', false, false), ('b0123456789abcdef', 1, 'schedule', true, 5, 'ops-node', false, null),
    ('b0123456789abcdef', 1, 'message', true, 5, 'ops-node', null, null)`);

  sent.length = 0;
  assert.equal(await sendDigest(db, mail, new Date("2026-10-10T16:00:00Z")), true);
  assert.equal(await sendDigest(db, mail, new Date("2026-10-10T17:00:00Z")), false, "once a day");
  assert.equal(await sendDigest(db, mail, new Date("2026-10-11T09:00:00Z")), false, "not before 15:00 UTC");
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /daily: .*, 2 used events,/);
  assert.match(sent[0].text, /Funnel/);
  assert.match(sent[0].text, /Bot events: 13, 7 failed \(54%\)\. Of the rest, used: 2 \([^)]*\), 1 of them quietly \([^)]*\); AI working: 1 \(.*\); only heard: 2; not tracked yet: 1 \(/);
  assert.ok(!sent[0].text.includes(SECRETS.botToken));
});

test("a bot's mass moderation (50 bans, kicks, timeouts and renames in 10 minutes, or 50 DMs) is found, to tell us; message deletes are the breaker's", async () => {
  const insert = (n: number, action: string, minutesAgo = 1, done = true) => db.query(`
    insert into discord_actions (bot, key, guild, action, target, done, at)
    select 'b0123456789abcdef', $1 || g, $2, $3, '300000000000000050', $4, now() - make_interval(mins => $5) from generate_series(1, $6) g`,
    [`${action}-${minutesAgo}-${done}-`, GUILD, action, done, minutesAgo, n]);
  await insert(20, "ban");
  await insert(10, "kick");
  await insert(10, "setNickname");
  // Neither old ones, nor ones not done, nor role changes count; nor deletes of messages, nor DMs toward the 50.
  await insert(20, "ban", 30);
  await insert(20, "ban", 1, false);
  await insert(20, "addRole");
  await insert(200, "deleteMessage");
  await insert(60, "deleteMessages");
  await insert(49, "dm");
  const key = "mass_moderation:b0123456789abcdef";
  const found = async () => (await detect(db)).find(finding => finding.key === key);
  assert.equal(await found(), undefined);
  await insert(10, "timeout");
  assert.deepEqual([(await found())?.severity, (await found())?.summary, (await found())?.detail], [
    "warn", "@mochi: 50 moderation actions and 49 DMs in 10 min (49 dm, 20 ban, 10 kick, 10 timeout, 10 setNickname; 1 server)",
    { bot: "b0123456789abcdef", actions: { dm: 49, ban: 20, kick: 10, timeout: 10, setNickname: 10 }, guilds: 1 },
  ]);
  // DMs alone, at their own 50.
  await db.query("delete from discord_actions where action <> 'dm'");
  assert.equal(await found(), undefined);
  await insert(1, "dm", 2);
  assert.equal((await found())?.summary, "@mochi: 50 DMs in 10 min (50 dm; 1 server)");
  await db.query("delete from discord_actions");
});

test("a bot whose moderation breaker is tripped is a finding while it is stopped: ours to look at when it acted as camel", async () => {
  const BOT = "b0123456789abcdef";
  const found = async () => (await detect(db)).find(finding => finding.key === `moderation_breaker:${BOT}`);
  assert.equal(await found(), undefined);
  await db.query("insert into moderation_breakers (bot, kind, count, max, guild, until) values ($1, 'members', 21, 20, $2, now() + interval '30 minutes')", [BOT, GUILD]);
  // On its own app: its owner's.
  const own = await found();
  assert.equal(own?.severity, "warn");
  assert.equal(classOf(own!), "user_fault");
  assert.match(own!.summary, /^@mochi: stopped from destructive actions until \d\d:\d\d UTC \(21 members against a limit of 20\)$/);
  assert.deepEqual({ ...own!.detail, until: null }, { bot: BOT, kind: "members", count: 21, max: 20, guild: GUILD, until: null, trips: 1, raised: false });
  assert.equal(fixFor("moderation_breaker", own!.detail!), `scripts/ops.ts bot ${BOT}`);
  // On the shared camel app: emailed as it opens.
  const { rows: [{ app }] } = await db.query("update discord_bots d set app = null from discord_bots old where d.bot = $1 and old.bot = d.bot returning old.app", [BOT]);
  const shared = await found();
  assert.equal(classOf(shared!), "platform_fault");
  assert.match(shared!.summary, /against a limit of 20; on the camel app\)$/);
  await db.query("update discord_bots set app = $2 where bot = $1", [BOT, app]);
  // Past a limit its owner raised: said, so the team knows the owner chose it.
  await db.query(`insert into bot_safety_limits (bot, limits, set_by) values ($1, '{"moderationPerMinute": 30, "queue": false, "breaker": {"members": 100}}', 'u1')`, [BOT]);
  assert.match((await found())!.summary, /\(21 members against a limit of 20, its owner's raised limit\)$/);
  assert.equal((await found())!.detail!.raised, true);
  await db.query("delete from bot_safety_limits");
  // Other servers remain separate findings, even with a bot-wide trip still open.
  await db.query("insert into moderation_breakers (bot, kind, count, max, guild, scope, until) values ($1, 'members', 21, 20, $2, $2, now() + interval '30 minutes')", [BOT, GUILD]);
  const scoped = (await detect(db)).filter(finding => finding.check === "moderation_breaker");
  assert.equal(new Set(scoped.map(finding => finding.key)).size, 2);
  assert.match(scoped.find(finding => finding.key.endsWith(`:${GUILD}`))!.summary, /in server/);
  // Lifted, or over: no longer found.
  await db.query("update moderation_breakers set until = now() where bot = $1", [BOT]);
  assert.equal(await found(), undefined);
  await db.query("delete from moderation_breakers");
});

test("a bot whose owner raised its safety limits is a quiet finding while they are raised: what, by whom, since when", async () => {
  const BOT = "b0123456789abcdef";
  const found = async () => (await detect(db)).find(finding => finding.key === `raised_safety_limits:${BOT}`);
  assert.equal(await found(), undefined);
  await db.query(`insert into bot_safety_limits (bot, limits, set_by, set_at) values ($1, '{"moderationPerMinute": 300, "queue": true, "breaker": {"members": 20, "channels": 25, "roles": 5, "messages": 500, "joins": 50}}', 'u1', '2026-10-29T12:00:00Z')`, [BOT]);
  const raised = await found();
  assert.equal(classOf(raised!), "quiet");
  assert.equal(raised!.summary, "@mochi: its owner raised its safety limits 2026-10-29 (300 moderation and role actions a minute, 25 channels deleted in 10 minutes)");
  assert.deepEqual([raised!.detail!.set_by, raised!.detail!.set_at, (raised!.detail!.limits as { breaker: { channels: number } }).breaker.channels], ["u1", "2026-10-29T12:00:00.000Z", 25]);
  assert.equal(fixFor("raised_safety_limits", raised!.detail!), `scripts/ops.ts bot ${BOT}`);
  // Back to the defaults (the row goes): resolved.
  await db.query("delete from bot_safety_limits");
  assert.equal(await found(), undefined);
});

test("a bot's sends refused for Missing Permissions are found: its role can't post, or see, a channel", async () => {
  const BOT = "b0123456789abcdef";
  const found = async () => (await detect(db)).filter(finding => finding.check === "missing_permissions");
  const refused = (n: number, minutesAgo = 1) => db.query(`
    insert into bot_events (bot, version, kind, ok, error, wall_ms, node, channel, at)
    select $1, 1, 'message', false, 'Error: Discord POST POST /channels/X/messages failed: 403 (50013) Missing Permissions', 5, 'ops-node', '200000000000000003', now() - make_interval(mins => $2)
    from generate_series(1, $3)`, [BOT, minutesAgo, n]);
  // Two in the last hour, and old ones, aren't enough.
  await refused(2);
  await refused(5, 90);
  assert.deepEqual(await found(), []);
  await refused(1);
  assert.deepEqual((await found()).map(finding => [finding.key, finding.summary]), [
    [`missing_permissions:${BOT}`, "@mochi: 3 sends refused for Missing Permissions in 1 channel (in 60 min)"],
  ]);
  await db.query("delete from bot_events where error like '%(50013)%'");
});

test("sign-in failing is found: critical while nobody signs in, warn while most fail; cancelled and old ones don't count, and it resolves once sign-ins work", async () => {
  // Ana's sign-in above may have recorded hers: from nothing here.
  await db.query("delete from ops_events where kind in ('signin_failed', 'signin_completed')");
  const found = async () => (await detect(db)).filter(finding => finding.check === "signin_failures");
  const failed = (code: string, detail: Record<string, unknown>, n = 1, minutesAgo = 1) => db.query(`
    insert into ops_events (kind, subject, detail, at) select 'signin_failed', $1, $2, now() - make_interval(mins => $3) from generate_series(1, $4)`,
    [code, JSON.stringify(detail), minutesAgo, n]);
  const completed = (n: number) => db.query(`
    insert into ops_events (kind, subject, detail) select 'signin_completed', '30000000000000020' || g, '{"isNew":true,"ref":null}' from generate_series(1, $1) g`, [n]);
  const refused = { stage: "token", status: 401, discordError: "invalid_client" };
  // People backing out, and failures from before the window, aren't failing now; nor are two failures.
  await failed("signin_cancelled", { stage: "callback", discordError: "access_denied" }, 5);
  await failed("discord_refused", refused, 3, 20);
  assert.deepEqual(await found(), []);
  await failed("rate_limited", { stage: "me", status: 429 });
  await failed("discord_refused", refused);
  assert.deepEqual(await found(), []);
  await failed("discord_refused", refused);
  const [broken] = await found();
  assert.deepEqual([broken?.key, broken?.severity, broken?.summary], ["signin_failures", "critical", "Sign-in: 3 failed, none succeeded in 15 min (top: discord_refused, invalid_client)"]);
  assert.deepEqual(broken.detail, { failed: 3, completed: 0, byCode: { discord_refused: 2, rate_limited: 1 }, example: { stage: "token", status: 401, discordError: "invalid_client" } });
  assert.equal((await reconcile(db, [broken])).opened.length, 1);

  // Someone signs in: most still fail (3 of 4), a warn.
  await completed(1);
  const [most] = await found();
  assert.deepEqual([most?.severity, most?.summary], ["warn", "Sign-in: 3 of 4 failed in 15 min (top: discord_refused, invalid_client)"]);
  // Half or fewer fail: nothing, and the finding resolves.
  await completed(2);
  const fixed = await found();
  assert.deepEqual(fixed, []);
  assert.ok((await reconcile(db, fixed, 0)).resolved.some(finding => finding.key === "signin_failures"));
  await db.query("delete from ops_events where kind in ('signin_failed', 'signin_completed')");
});

test("sign-in failures before reaching Discord raise nothing, however many and with nobody signing in: anyone can call the callback", async () => {
  await db.query("delete from ops_events where kind in ('signin_failed', 'signin_completed')");
  // A burst of garbage callbacks (no code or state), backing out, and unknown or old states.
  await db.query(`
    insert into ops_events (kind, subject, detail) select 'signin_failed', code, jsonb_build_object('stage', stage)
    from (values ('invalid_callback', 'callback'), ('signin_cancelled', 'callback'), ('signin_expired', 'state')) failures (code, stage), generate_series(1, 20)`);
  assert.deepEqual((await detect(db)).filter(finding => finding.check === "signin_failures"), []);
  await db.query("delete from ops_events where kind = 'signin_failed'");
});

// Sign-ups by the hour, in a June of 2025 of their own: before anyone else here signed up, so only these count.
const QUIET_AT = new Date("2025-06-18T20:00:00Z");
let signups = 0;
/** `n` new accounts `hoursAgo` before QUIET_AT (an id of `id` instead, for the team's). */
const signup = async (hoursAgo: number, n = 1, id?: string) => {
  for (let i = 0; i < n; i++) {
    await db.query("insert into users (id, name, created_at) values ($1, 'New', $2)", [id ?? `4000000000000${String(signups++).padStart(5, "0")}`, new Date(QUIET_AT.getTime() - hoursAgo * 3600_000)]);
  }
};
const clearSignups = () => db.query("delete from users where id like '4000000000000%' or id in ('pw_quiet', '300000000000000066')");

test("sign-ups gone quiet are found against the same hours of the last 7 days, once a spell, and close quietly when someone signs up", async () => {
  const TEAM = "300000000000000066";
  // The first account 8 days back, then 5 in these hours on each of the 7 days, and the last 5 hours ago.
  await signup(8 * 24);
  for (let day = 1; day <= 7; day++) await signup(day * 24 + 2, 5);
  await signup(5);
  // The team's new accounts (on the list, or operator-made) aren't sign-ups.
  await signup(1, 1, TEAM);
  await signup(1, 1, "pw_quiet");
  const [quiet] = await signupsQuiet(db, QUIET_AT, [TEAM]);
  assert.deepEqual([quiet?.key, quiet?.severity, quiet?.once, quiet?.summary], [
    "signups_quiet:2025-06-18T15:00:00.000Z", "warn", true, "No sign-ups in 4 h; usually ~5 by now (last 2025-06-18 15:00 UTC)",
  ]);
  assert.deepEqual(quiet.detail, { lastSignupAt: "2025-06-18T15:00:00.000Z", quietHours: 4, usual: 5, days: 7 });
  assert.equal((await signupsQuiet(db, QUIET_AT)).length, 0, "without the list, the team's account is a sign-up");

  // Emailed once; found again, nothing more.
  sent.length = 0;
  const emails = () => sent.filter(message => message.text.includes("No sign-ups"));
  assert.equal((await reconcile(db, [quiet])).opened.length, 1);
  await notify(db, mail);
  assert.match(emails()[0]?.subject ?? "", /No sign-ups in 4 h/);
  assert.equal((await reconcile(db, await signupsQuiet(db, QUIET_AT, [TEAM]))).opened.length, 0);

  // Someone signs up: not found, so resolved, without a "resolved" email.
  await signup(0.2);
  const back = await signupsQuiet(db, QUIET_AT, [TEAM]);
  assert.deepEqual(back, []);
  assert.ok((await reconcile(db, back, 0)).resolved.some(finding => finding.key === quiet.key));
  await notify(db, mail);
  assert.equal(emails().length, 1);
  // Found again in the same spell (as when the usual count dips under 4 and comes back): never opened twice.
  await db.query("delete from users where id like '4000000000000%' and created_at > $1", [new Date(QUIET_AT.getTime() - 1800_000)]);
  assert.equal((await reconcile(db, await signupsQuiet(db, QUIET_AT, [TEAM]))).opened.length, 0);
  await clearSignups();
});

test("sign-ups gone quiet aren't found at night (few usual), or before 3 days since the first account", async () => {
  // Night: one a day in these hours.
  await signup(8 * 24);
  for (let day = 1; day <= 7; day++) await signup(day * 24 + 2);
  assert.deepEqual(await signupsQuiet(db, QUIET_AT), []);
  await clearSignups();

  // Busy hours, but only 2 days since the first account; a third day, and it is found.
  await signup(2 * 24 + 5);
  for (const day of [1, 2]) await signup(day * 24 + 2, 6);
  assert.deepEqual(await signupsQuiet(db, QUIET_AT), []);
  await signup(3 * 24 + 5);
  await signup(3 * 24 + 2, 6);
  const [quiet] = await signupsQuiet(db, QUIET_AT);
  assert.deepEqual(quiet?.detail, { lastSignupAt: "2025-06-17T18:00:00.000Z", quietHours: 4, usual: 6, days: 3 });
  await clearSignups();
});

test("a busy bot gone quiet is found; the messages a bot without a message handler ran for nothing don't count", async () => {
  const BOT = "b00000000000000a5";
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, 'dice', '{}')", [BOT]);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [BOT]);
  await db.query("insert into bot_releases (bot, version) values ($1, 1)", [BOT]);
  // Every hour for the week before its last event, 8 hours ago: steady, and silent past 6 hours and 3 times its lull.
  const ran = (kind: string) => db.query(`
    insert into bot_events (bot, version, kind, ok, wall_ms, node, at) select $1, 1, $2, true, 5, 'ops-node', now() - interval '8 hours' - make_interval(hours => h) from generate_series(0, 167) h`, [BOT, kind]);
  const silent = async () => (await detect(db)).filter(finding => finding.key === `silent_bot:${BOT}`).map(finding => finding.summary);
  // Its messages, none for 8 hours: its handlers not known, so they count.
  await ran("message");
  assert.deepEqual(await silent(), ["@dice: no events for 8 h (24 a day the week before, longest daily lull about 1 h)"]);
  // Slash commands only: those messages never ran anything, and it gets none now.
  await db.query("update bot_versions set handlers = '{command}' where bot = $1", [BOT]);
  assert.deepEqual(await silent(), []);
  // Its commands count.
  await ran("command");
  assert.deepEqual(await silent(), ["@dice: no events for 8 h (24 a day the week before, longest daily lull about 1 h)"]);
  // Under its own app, connected, which its owner then removed from its only server (#306): their doing, no finding.
  const APP = "1562551716451319879";
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, gateway_state)
    values ($1, $2, '1562551716451319880', 'Easy Systems', 'ab', 'sealed', 'ready', 'connected')`, [APP, ANA.id]);
  await db.query("update discord_bots set app = $2 where bot = $1", [BOT, APP]);
  await db.query("insert into discord_bindings (bot, guild, channels) values ($1, '1562414488215486464', '{}')", [BOT]);
  await db.query("insert into app_guilds (app, guild, name, installed) values ($1, '1562414488215486464', 'Easy', true)", [APP]);
  assert.equal((await silent()).length, 1, "in its server: found");
  await db.query("update app_guilds set installed = false where app = $1", [APP]);
  assert.deepEqual(await silent(), []);
  await db.query("delete from discord_bindings where bot = $1", [BOT]);
  await db.query("update discord_bots set app = null where bot = $1", [BOT]);
  await db.query("delete from discord_apps where application_id = $1", [APP]);
  await db.query("delete from bot_events where bot = $1", [BOT]);
  await db.query("delete from bot_releases where bot = $1", [BOT]);
  await db.query("delete from bot_versions where bot = $1", [BOT]);
  await db.query("delete from discord_bots where bot = $1", [BOT]);
});

test("camelRun's monthly spend opens a finding at 50% and at 80% of the cap, with its pace and the day it would hit the cap", async () => {
  const now = new Date("2026-10-10T12:00:00Z");
  let spent = 400;
  const reads = { monthSpend: async () => spent, capUsd: 1_000 };
  await refreshExternal(db, reads, now);
  assert.deepEqual(await camelRunSpend(db, now), [], "40%: nothing");
  spent = 500;
  await refreshExternal(db, reads, now);
  const [half] = await camelRunSpend(db, now);
  assert.equal(half.key, "camelrun_spend:2026-10:50");
  assert.equal(half.severity, "warn");
  // 500 over 9.5 days: $52.63 a day, so the other $500 takes 9.5 days more.
  assert.equal(half.detail!.dailyUsd, 52.63);
  assert.equal(half.detail!.capAt, "2026-10-20T00:00:00.000Z");
  assert.match(half.summary, /\$500\.00 of the \$1000\.00 cap \(50%\), \$52\.63 a day; reaches the cap about 2026-10-20/);
  sent.length = 0;
  assert.equal((await reconcile(db, [half])).opened.length, 1);
  assert.equal((await reconcile(db, [half])).opened.length, 0, "once a month per level");
  spent = 850;
  await refreshExternal(db, reads, now);
  const [high] = await camelRunSpend(db, now);
  assert.equal(high.key, "camelrun_spend:2026-10:80");
  assert.equal(high.severity, "critical");
  assert.equal((await reconcile(db, [high])).opened.length, 1);
  await notify(db, mail);
  assert.match(sent.map(message => message.subject).join("\n"), /CRITICAL/);
  // A new month starts from nothing: last month's reading says nothing about it.
  assert.deepEqual(await camelRunSpend(db, new Date("2026-11-01T01:00:00Z")), []);
  // A failed read keeps the last one.
  await refreshExternal(db, { monthSpend: async () => { throw new Error("camelRun down"); } }, now);
  assert.equal((await camelRunSpend(db, now))[0].key, "camelrun_spend:2026-10:80");
});

test("camelRun's busy agents: the day's peak opens a finding at 80% and at 95% of the tenant's limit", async () => {
  const now = new Date("2026-10-17T12:00:00Z");
  let busy = 300;
  const reads = { busyAgents: async () => ({ busy, limit: 500 }) };
  await refreshExternal(db, reads, now);
  assert.deepEqual(await camelRunBusy(db, now), [], "60%: nothing");
  busy = 410;
  await refreshExternal(db, reads, now);
  busy = 20;
  await refreshExternal(db, reads, now);
  const [high] = await camelRunBusy(db, now);
  assert.equal(high.key, "camelrun_busy:2026-10-17:80", "the peak is kept after the burst ends");
  assert.equal(high.severity, "warn");
  assert.equal(classOf(high), "product_signal");
  assert.match(high.summary, /peaked at 410 of the tenant's 500 today \(82%\)/);
  busy = 480;
  await refreshExternal(db, reads, now);
  const [critical] = await camelRunBusy(db, now);
  assert.equal(critical.key, "camelrun_busy:2026-10-17:95");
  assert.equal(classOf(critical), "platform_fault");
  // A new day starts from its own reading, and a failed read keeps the last one.
  const tomorrow = new Date("2026-10-18T01:00:00Z");
  assert.deepEqual(await camelRunBusy(db, tomorrow), []);
  busy = 10;
  await refreshExternal(db, reads, tomorrow);
  assert.deepEqual(await camelRunBusy(db, tomorrow), [], "yesterday's peak doesn't carry over");
  await refreshExternal(db, { busyAgents: async () => { throw new Error("camelRun down"); } }, tomorrow);
  assert.deepEqual(await camelRunBusy(db, tomorrow), []);
});

test("a server count kept before `verified` was is read again at once, and a verified app's finding closes", async () => {
  const day = new Date("2026-10-17T16:29:50Z");
  await db.query(`insert into ops_state (key, value, updated_at) values ('guild_count', $1, $2)
    on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
    [JSON.stringify({ count: 108, userInstalls: 20, userAuthorizations: null, at: day.toISOString() }), day]);
  const [stale] = await guilds(db);
  assert.equal(stale.key, "guilds:shared", "the old reading still finds it");
  assert.equal((await reconcile(db, [stale])).opened.length, 1);
  let reads = 0;
  const external = { appReach: async () => { reads++; return { guilds: 121, userInstalls: 20, userAuthorizations: null, verified: true }; } };
  const later = new Date("2026-10-17T22:00:00Z");
  await refreshExternal(db, external, later);
  assert.equal(reads, 1, "not a day after the old reading: now");
  assert.deepEqual(await guilds(db), []);
  assert.deepEqual((await reconcile(db, [], 0)).resolved.map(row => row.key).filter(key => key === "guilds:shared"), ["guilds:shared"]);
  const { rows } = await db.query("select resolved_at from ops_findings where key = 'guilds:shared' order by id desc limit 1");
  assert.ok(rows[0]?.resolved_at, "resolved");
  await refreshExternal(db, external, new Date("2026-10-17T23:00:00Z"));
  assert.equal(reads, 1, "a reading with `verified` waits its day");
  await db.query("delete from ops_state where key = 'guild_count'");
});

test("the camel app's server count is read once a day, and found at 75 (critical at 95)", async () => {
  let reads = 0, count = 74, verified = false;
  const external = { appReach: async () => { reads++; return { guilds: count, userInstalls: 7, userAuthorizations: 40, verified }; } };
  const day = new Date("2026-10-10T12:00:00Z");
  await refreshExternal(db, external, day);
  assert.deepEqual(await guilds(db), []);
  count = 80;
  await refreshExternal(db, external, new Date("2026-10-10T18:00:00Z"));
  assert.equal(reads, 1, "not again the same day");
  assert.deepEqual(await guilds(db), []);
  await refreshExternal(db, external, new Date("2026-10-11T12:00:00Z"));
  assert.equal(reads, 2);
  const [found] = await guilds(db);
  assert.equal(found.key, "guilds:shared");
  assert.equal(found.severity, "warn");
  assert.match(found.summary, /80 servers: request Discord verification/);
  count = 96;
  await refreshExternal(db, external, new Date("2026-10-12T12:00:00Z"));
  assert.equal((await guilds(db))[0].severity, "critical");
  // Verified (its bot user's VERIFIED_BOT flag), the cap is gone: nothing, however many servers.
  verified = true;
  count = 121;
  await refreshExternal(db, external, new Date("2026-10-13T12:00:00Z"));
  assert.deepEqual(await guilds(db), []);
  verified = false;
  count = 96;
  await refreshExternal(db, external, new Date("2026-10-14T12:00:00Z"));
  assert.equal((await guilds(db))[0].severity, "critical");
  const health = await (await ops("health")).json() as any;
  assert.equal(health.guilds.count, 96);
  assert.equal(health.guilds.userInstalls, 7);
});

test("the shared app's reach: its servers' members (GUILD_CREATE) summed, found at 7,500 and critical at 9,000 of the 10,000 review line", async () => {
  const directory = new PgBotDirectory(db);
  await directory.guildInstalled("100000000000000071", "Big", { memberCount: 6_000 });
  await directory.guildInstalled("100000000000000072", "Small", { memberCount: 1_000 });
  assert.deepEqual(await reach(db), []);
  await directory.guildInstalled("100000000000000073", "Another", { memberCount: 600 });
  // A GUILD_CREATE without a count keeps the last one; a server the app left counts no more.
  await directory.guildInstalled("100000000000000072", "Small", undefined);
  const [found] = await reach(db);
  assert.equal(found.key, "reach:shared");
  assert.equal(found.severity, "warn");
  assert.match(found.summary, /reaches up to 7600 users in \d+ servers: Discord reviews Message Content and Server Members access from 10000/);
  await directory.guildInstalled("100000000000000073", "Another", { memberCount: 2_000 });
  assert.equal((await reach(db))[0].severity, "critical");
  const health = await (await ops("health")).json() as any;
  assert.equal(health.reach.users, 9_000);
  assert.equal(health.reach.review, 10_000);
  await directory.guildRemoved("100000000000000071");
  assert.deepEqual(await reach(db), []);
  await db.query("delete from discord_guilds where guild = any($1)", [["100000000000000071", "100000000000000072", "100000000000000073"]]);
});

test("a bot added to a channel its app's gateway sends obfuscated (it can't view it) is found until the channel comes in full", async () => {
  const directory = new PgBotDirectory(db);
  const SHARED = "b00000000000000c1", G = "100000000000000081", SECRET = "200000000000000081", OPEN = "200000000000000082", ELSE = "200000000000000083";
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, 'lurker', '{}') on conflict do nothing", [SHARED]);
  await db.query("insert into discord_bindings (bot, guild, channels) values ($1, $2, $3)", [SHARED, G, [SECRET, OPEN]]);
  const hidden = (id: string) => ({ id, guild_id: G, type: 0, name: "___hidden___", flags: 1 << 17, permission_overwrites: [{ id: G, type: 0, allow: "0", deny: "1024" }] });
  // GUILD_CREATE: the bound channel it can't view, and one no bot is in (not kept).
  await directory.channelVisibility(null, channelVisibility("GUILD_CREATE", { id: G, name: "S", channels: [hidden(SECRET), hidden(ELSE), { id: OPEN, guild_id: G, type: 0, name: "open", flags: 0 }] })!);
  // The same channel seen hidden by some own app is that app's, not the shared one's: no bot of it is there.
  await directory.channelVisibility("600000000000000001", channelVisibility("CHANNEL_UPDATE", hidden(OPEN))!);
  assert.deepEqual((await db.query("select app, channel from discord_hidden_channels order by channel")).rows, [{ app: "", channel: SECRET }]);
  const [found] = await hiddenChannels(db);
  assert.equal(found.key, `hidden_channels:${SHARED}`);
  assert.match(found.summary, /^@lurker: added to 1 channel the camel app can't view \(private\), so it hears nothing there: allow View Channel/);
  assert.deepEqual(found.detail!.channels, [SECRET]);
  assert.ok(!JSON.stringify(found).includes("___hidden___"), "never the placeholder name");
  assert.ok((await detect(db)).some(finding => finding.key === `hidden_channels:${SHARED}`));
  // Paused, it hears nothing anyway, and its owner isn't told (owner-notices.ts): no finding either.
  await db.query("insert into users (id, name) values ('300000000000000081', 'Lurker') on conflict do nothing");
  await db.query("insert into app_bots (bot, owner, paused) values ($1, $2, true)", [SHARED, "300000000000000081"]);
  assert.deepEqual(await hiddenChannels(db), []);
  await db.query("delete from app_bots where bot = $1", [SHARED]);
  // Allowed View Channel: Discord sends it in full again.
  await directory.channelVisibility(null, channelVisibility("CHANNEL_UPDATE", { id: SECRET, guild_id: G, type: 0, name: "secret", flags: 0 })!);
  assert.deepEqual(await hiddenChannels(db), []);
  // Hidden again, then a reconnect's GUILD_CREATE with it in full clears it too.
  await directory.channelVisibility(null, channelVisibility("CHANNEL_UPDATE", hidden(SECRET))!);
  assert.equal((await hiddenChannels(db)).length, 1);
  await directory.channelVisibility(null, channelVisibility("GUILD_CREATE", { id: G, channels: [{ id: SECRET, guild_id: G, type: 0, name: "secret" }] })!);
  assert.deepEqual(await hiddenChannels(db), []);
  await db.query("delete from discord_bots where bot = $1", [SHARED]);
  await db.query("delete from discord_hidden_channels");
});

test("the provider's refusals are no failed turns: one quiet finding per person a day, labelled in errors and the digest", async () => {
  const REFUSED = "This request triggered restrictions on violative cyber content and was blocked under Anthropic's Usage Policy.";
  await db.query("delete from ops_events where kind = 'builder_turn_error'");
  await db.query("insert into users (id, name) values ('300000000000000077', 'Rex') on conflict do nothing");
  // Two flagged as recorded, one from before the flag (known by its error).
  for (const detail of [{ ts: "1", error: REFUSED, refusal: true }, { ts: "2", error: REFUSED, refusal: true }, { ts: "3", error: REFUSED }]) {
    await db.query("insert into ops_events (kind, subject, detail) values ('builder_turn_error', '300000000000000077', $1)", [JSON.stringify(detail)]);
  }
  const builderFindings = async () => (await detect(db)).filter(finding => ["builder_turns", "builder_refusals"].includes(finding.check));
  const found = await builderFindings();
  const day = new Date().toISOString().slice(0, 10);
  assert.deepEqual(found.map(finding => finding.key), [`builder_refusals:300000000000000077:${day}`], "no builder_turns finding");
  assert.equal(found[0].summary, "camel-builder: the model provider blocked 3 of Rex's requests today (safety filter)");
  assert.equal(found[0].once, true);

  // A product signal: opened once that day, however often it is found, and never emailed alone (the digest has it).
  sent.length = 0;
  assert.equal((await reconcile(db, found)).opened.length, 1);
  assert.equal(classOf(found[0]), "product_signal");
  await notify(db, mail);
  await db.query("insert into ops_events (kind, subject, detail) values ('builder_turn_error', '300000000000000077', $1)", [JSON.stringify({ ts: "4", error: REFUSED, refusal: true })]);
  await reconcile(db, [], 0);
  assert.equal((await reconcile(db, await builderFindings())).opened.length, 0);
  await notify(db, mail);
  assert.equal(sent.filter(message => message.subject.includes("blocked")).length, 0);

  // Real failures still open builder_turns, counting only themselves.
  for (const ts of ["5", "6"]) await db.query("insert into ops_events (kind, subject, detail) values ('builder_turn_error', $1, $2)", [ANA.id, JSON.stringify({ ts, error: "529 overloaded" })]);
  const turns = (await builderFindings()).find(finding => finding.key === "builder_turns");
  assert.equal(turns?.summary, "camel-builder: 2 turns failed for 1 people in 30 min");
  assert.equal(turns?.detail?.example, "529 overloaded");

  // scripts/ops.ts errors and the digest tell them apart.
  const errors = await (await ops("errors?since=1h")).json() as any;
  assert.deepEqual(errors.builderTurns.map((turn: any) => turn.refused), [false, false, true, true, true, true]);
  await db.query("update ops_state set value = '' where key = 'digest_day'");
  sent.length = 0;
  assert.equal(await sendDigest(db, mail, new Date(`${day}T23:00:00Z`)), true);
  assert.match(sent[0].text, /failed turns: 2; blocked by the provider's safety filter: 4;/);
});

test("the digest counts every failed and blocked turn of the day, past errors' 20 latest", async () => {
  await db.query("delete from ops_events where kind = 'builder_turn_error'");
  const REFUSED = "This request triggered restrictions on violative cyber content and was blocked.";
  // 25 failures, 30 refusals (12 recorded before the flag, known by their error), and one from yesterday.
  await db.query(`insert into ops_events (kind, subject, detail) select 'builder_turn_error', $1, jsonb_build_object('ts', g::text, 'error', '529 overloaded ' || g, 'refusal', false) from generate_series(1, 25) g`, [ANA.id]);
  await db.query(`insert into ops_events (kind, subject, detail) select 'builder_turn_error', '300000000000000077', jsonb_build_object('ts', g::text, 'error', $1::text, 'refusal', true) from generate_series(26, 43) g`, [REFUSED]);
  await db.query(`insert into ops_events (kind, subject, detail) select 'builder_turn_error', '300000000000000077', jsonb_build_object('ts', g::text, 'error', $1::text) from generate_series(44, 55) g`, [REFUSED]);
  await db.query(`insert into ops_events (kind, subject, detail, at) values ('builder_turn_error', $1, '{"ts":"0","error":"old"}', now() - interval '25 hours')`, [ANA.id]);
  const errors = await (await ops("errors?since=24h")).json() as any;
  assert.equal(errors.builderTurns.length, 20, "the list stays short");
  assert.match((await digest(db)).text, /failed turns: 25; blocked by the provider's safety filter: 30;/);
});

test("the watcher records a refused turn from the builder's history as the provider's refusal", async () => {
  await db.query("delete from ops_events where kind = 'builder_turn_error'");
  await db.query("insert into ops_events (kind, subject) values ('builder_send', $1)", [ANA.id]);
  const agent = camelRun.agent(session.agentId)!;
  const history = agent.history;
  agent.history = [
    { role: "user", content: [{ type: "text", text: SECRETS.prompt }], timestamp: Date.now() - 6_000 },
    { role: "assistant", content: [], stopReason: "error", errorMessage: "This request triggered restrictions on violative cyber content and was blocked.", timestamp: Date.now() - 5_000 },
    { role: "user", content: [{ type: "text", text: SECRETS.prompt }], timestamp: Date.now() - 4_000 },
    { role: "assistant", content: [], stopReason: "error", errorMessage: "529 overloaded", timestamp: Date.now() - 3_000 },
  ];
  try {
    await detect(db, { camelRun: new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch }) });
    const { rows } = await db.query("select detail from ops_events where kind = 'builder_turn_error' and subject = $1 order by id", [ANA.id]);
    assert.deepEqual(rows.map(row => [row.detail.error.slice(0, 20), row.detail.refusal]), [["This request trigger", true], ["529 overloaded", false]]);
  } finally {
    agent.history = history;
  }
});

test("a turn camelRun's end-user credit stopped is the person's day used up, not a failed turn: builder_budget, no builder_turns finding", async () => {
  await db.query("delete from ops_events where kind in ('builder_turn_error', 'builder_budget')");
  await db.query("insert into ops_events (kind, subject) values ('builder_send', $1)", [ANA.id]);
  const agent = camelRun.agent(session.agentId)!;
  const history = agent.history;
  const stopped = (timestamp: number, errorMessage: string) => ({ role: "assistant", content: [], stopReason: "error", errorMessage, timestamp });
  agent.history = [
    stopped(Date.now() - 6_000, 'This end user is out of credit: the free $1.00 for "builder" today is used up, and their balance is $0.00'),
    stopped(Date.now() - 5_000, 'This end user has too little credit left for this call: $0.00 is left of the free $1.00 for "builder" today, and their balance is $0.00'),
    stopped(Date.now() - 4_000, 'This end user reached the daily limit of $5.00 of paid credit for "builder", and the free $1.00 for "builder" today is used up'),
  ];
  const operator = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
  try {
    const found = await detect(db, { camelRun: operator });
    assert.equal(found.filter(finding => finding.check === "builder_turns").length, 0);
    assert.equal(found.filter(finding => finding.key.startsWith(`budget:${ANA.id}:`)).length, 1, "the day's budget finding says it");
    // Once each, however often the watcher reads the history.
    await detect(db, { camelRun: operator });
    const count = async (kind: string) => (await db.query("select count(*)::int as n from ops_events where kind = $1 and subject = $2", [kind, ANA.id])).rows[0].n;
    assert.equal(await count("builder_turn_error"), 0);
    assert.equal(await count("builder_budget"), 3);
    // A failure of the provider's stays a failed turn.
    agent.history = [stopped(Date.now() - 3_000, "429 Provider returned error: rate-limited upstream"), stopped(Date.now() - 2_000, "529 overloaded")];
    const turns = (await detect(db, { camelRun: operator })).find(finding => finding.key === "builder_turns");
    assert.equal(turns?.summary, "camel-builder: 2 turns failed for 1 people in 30 min");
    assert.equal(await count("builder_budget"), 3);
  } finally {
    agent.history = history;
    await db.query("delete from ops_events where kind in ('builder_turn_error', 'builder_budget')");
  }
});

// The backfill (src/ops/activity.ts) over Ana's history, and Bea's and Cid's camel-builders, both after hers.
const PRIVATE = "BACKFILL-PRIVATE-TEXT";
const BEA = "300000000000000012", CID = "300000000000000013";
/** Noon UTC (and `seconds`) `daysAgo` days back, and that UTC day. */
const noon = (daysAgo: number, seconds = 0) => { const now = new Date(); return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, 12, 0, seconds); };
const dayOf = (daysAgo: number) => new Date(noon(daysAgo)).toISOString().slice(0, 10);
const said = (daysAgo: number, seconds: number, extra: Record<string, unknown> = {}) => ({ role: "user", content: [{ type: "text", text: `${PRIVATE} ${seconds}` }], timestamp: noon(daysAgo, seconds), ...extra });
const answered = (daysAgo: number, seconds: number) => ({ role: "assistant", content: [{ type: "text", text: PRIVATE }], stopReason: "stop", timestamp: noon(daysAgo, seconds) });
// Ana's: 40 days ago, two; 5 days ago, two of hers, a worker's notice and someone else's; 3 days ago, one; today, one,
// but today was counted as it came (her builder_daily row from the web), so the day is hers already.
const anaHistory = [
  said(40, 1), answered(40, 2), said(40, 3), answered(40, 4),
  said(5, 1, { from: { id: ANA.id, name: "Ana" } }), answered(5, 2),
  said(5, 3, { source: { kind: "agent", agentId: "worker_1", name: "worker" } }), said(5, 4, { from: { id: "300000000000000999", name: "Not Ana" } }),
  { role: "toolResult", toolName: "list_bots", content: [{ type: "text", text: PRIVATE }], timestamp: noon(5, 5) }, said(5, 6), answered(5, 7),
  said(3, 1), answered(3, 2),
  said(0, 1), answered(0, 2),
];
const anaRows = [
  { owner: ANA.id, day: dayOf(40), source: "history", messages: 2 },
  { owner: ANA.id, day: dayOf(5), source: "history", messages: 2 },
  { owner: ANA.id, day: dayOf(3), source: "history", messages: 1 },
  { owner: ANA.id, day: dayOf(0), source: "web", messages: 1 },
];
const backfillRows = async () => (await db.query(`
  select owner, to_char(day, 'YYYY-MM-DD') as day, source, messages from builder_daily where owner = any($1) order by owner, day, source`, [[ANA.id, BEA, CID]])).rows;
const backfillState = async () => {
  const { rows: [row] } = await db.query("select value from ops_state where key = $1", [BACKFILL_KEY]);
  return row ? JSON.parse(row.value) : null;
};
/** No test waits: no gaps between people or pages, and a failed person is due again at once. */
const quick = { delayMs: 0, pageDelayMs: 0, retryMs: 0 };

test("camel-builder's days before counting began are rebuilt from its history: its person's own messages by UTC day, counts only", async () => {
  const agent = camelRun.agent(session.agentId)!;
  const history = agent.history;
  agent.history = anaHistory;
  // Bea's first read fails (500); Cid's agent is gone from camelRun (nothing to rebuild).
  await db.query("insert into users (id, name) values ($1, 'Bea'), ($2, 'Cid')", [BEA, CID]);
  await db.query("insert into builder_agents (owner, agent, setup) values ($1, 'agent-bea', '[]'), ($2, 'agent-cid', '[]')", [BEA, CID]);
  camelRun.fail("GET", /^\/v1\/agents\/agent-bea\/history/);
  const operator = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
  const logged: string[] = [];
  const [log, error] = [console.log, console.error];
  try {
    // Another node's fresh claim: not now. A claim left for an hour (a node that died) is taken over.
    await db.query(`insert into ops_state (key, value) values ($1, '{"claim":"another"}')`, [BACKFILL_KEY]);
    assert.deepEqual(await backfillBuilderHistory(db, operator, quick), { state: "busy" });
    await db.query("update ops_state set updated_at = now() - interval '2 hours' where key = $1", [BACKFILL_KEY]);
    console.log = (...args: unknown[]) => void logged.push(args.join(" "));
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    // Bea failed: tried again later, so not done yet.
    assert.deepEqual(await backfillBuilderHistory(db, operator, { ...quick, pageSize: 3, node: "ops-node" }), { state: "pending", retry: 1 });
    assert.match(logged.join("\n"), /builder_backfill_user_failed.*300000000000000012.*"attempts":1/);
    const pending = await backfillState();
    assert.deepEqual([pending.claim, pending.passed, Object.keys(pending.retry), pending.done], [undefined, true, [BEA], undefined]);
    assert.deepEqual(await backfillRows(), anaRows);
    const { rows: active } = await db.query("select to_char(day, 'YYYY-MM-DD') as day from user_days where owner = $1 and day < (now() at time zone 'utc')::date order by day", [ANA.id]);
    assert.deepEqual(active.map(row => row.day), [dayOf(40), dayOf(5), dayOf(3)]);
    // Her second try reads (nothing there): nobody is left, so it is done.
    const result = await backfillBuilderHistory(db, operator, { ...quick, pageSize: 3, node: "ops-node" });
    [console.log, console.error] = [log, error];
    assert.ok(result.state === "ran", JSON.stringify(result));
    assert.ok(result.counts.pages > 4, "paged back to the start");
    assert.deepEqual([{ ...result.counts, pages: 0 }, result.gaveUp], [{ users: 3, days: 3, messages: 5, pages: 0, truncated: 0 }, []]);
    const { rows: [event] } = await db.query("select subject, node, detail from ops_events where kind = 'builder_backfill'");
    assert.deepEqual({ ...event, detail: { ...event.detail, pages: 0 } }, { subject: null, node: "ops-node", detail: { users: 3, days: 3, messages: 5, pages: 0, truncated: 0, gaveUp: 0 } });

    // Once over, never again: run again (here or on another node), it does nothing, whatever the history says now.
    agent.history = [said(9, 1)];
    assert.deepEqual(await backfillBuilderHistory(db, operator, quick), { state: "done" });
    assert.deepEqual(await backfillRows(), anaRows);
    assert.deepEqual(Object.keys(await backfillState()).sort(), ["counts", "done", "gaveUp", "node"]);

    // Nothing anyone wrote is kept, in any table, nor logged.
    const { rows: tables } = await db.query("select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE'");
    for (const { table_name: table } of tables) {
      const { rows: kept } = await db.query(`select t::text as row from "${table}" t`);
      assert.ok(!kept.some(row => row.row.includes(PRIVATE)), `${table} holds message text`);
    }
    assert.ok(!logged.join("\n").includes(PRIVATE), "logged message text");
  } finally {
    [console.log, console.error] = [log, error];
    agent.history = history;
  }
});

test("the backfill goes on: a drain mid-person stops it for later, two nodes never both run it, a taken claim stops it, a 429 waits, and a failing person is given up on after 5 tries", async () => {
  const agent = camelRun.agent(session.agentId)!;
  const history = agent.history;
  agent.history = anaHistory;
  const operator = new CamelRun({ url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch });
  const reads: Array<{ agent: string; at: number }> = [];
  /** camelRun as each step plays it: `onRead` before each read; Bea's reads always 429 (Retry-After 150 ms). */
  let onRead: (read: number, signal?: AbortSignal) => Promise<void> | void = () => {};
  const playing: Pick<CamelRun, "history"> = {
    async history(id, limit, signal, before) {
      reads.push({ agent: id, at: Date.now() });
      await onRead(reads.length, signal);
      if (id === "agent-bea") throw new CamelRunError(429, "slow down", undefined, 150);
      // A sloppy page: two entries the page before it had too. They're not counted again.
      return operator.history(id, before === undefined ? limit : limit + 2, signal, before === undefined ? before : before + 2);
    },
  };
  const [log, error] = [console.log, console.error];
  console.log = () => {};
  console.error = () => {};
  try {
    // Deleting its row runs it again (its writes are set, not added).
    await db.query("delete from ops_state where key = $1", [BACKFILL_KEY]);
    // Two nodes at once, each with its own drain: one runs it, the other is told it's busy. The one running holds its
    // first read until the other has answered (so that answer comes while its claim is fresh), then is drained mid-Ana
    // (her second page): stopped, not her failure, with its claim let go and nothing of hers marked done.
    /** Each read's signal (the run's drain joined with a timeout) → that run's drain. */
    const drainOf = new WeakMap<AbortSignal, AbortController>();
    const node = (drain: AbortController): Pick<CamelRun, "history"> => ({
      history(id, limit, signal, before) {
        if (signal) drainOf.set(signal, drain);
        return playing.history(id, limit, signal, before);
      },
    });
    let runs: Array<Promise<BackfillResult>> = [];
    onRead = async (read, signal) => {
      if (read === 1) await Promise.race(runs);
      if (read === 2) { drainOf.get(signal!)!.abort(); signal!.throwIfAborted(); }
    };
    runs = [1, 2].map(() => {
      const drain = new AbortController();
      return backfillBuilderHistory(db, node(drain), { ...quick, pageSize: 2, signal: drain.signal });
    });
    const raced = await Promise.all(runs);
    assert.deepEqual(raced.map(result => result.state).sort(), ["busy", "stopped"]);
    const stopped = await backfillState();
    assert.deepEqual([stopped.claim, stopped.cursor, stopped.passed, stopped.retry, stopped.counts.users], [undefined, undefined, undefined, {}, 0]);

    // A node whose claim another took over (renewing it every 10 pages finds it gone) stops too.
    onRead = async read => { if (read === 5) await db.query(`update ops_state set value = jsonb_set(value::jsonb, '{claim}', '"another"')::text where key = $1`, [BACKFILL_KEY]); };
    assert.deepEqual(await backfillBuilderHistory(db, playing, { ...quick, pageSize: 1 }), { state: "busy" });
    await db.query("update ops_state set updated_at = now() - interval '2 hours' where key = $1", [BACKFILL_KEY]);

    // Taken over: Ana again (the same counts, a page read twice or not), Bea's 429 waits its Retry-After before Cid.
    onRead = () => {};
    reads.length = 0;
    assert.deepEqual(await backfillBuilderHistory(db, playing, { ...quick, pageSize: 2 }), { state: "pending", retry: 1 });
    assert.deepEqual(await backfillRows(), anaRows);
    const bea = reads.find(read => read.agent === "agent-bea")!, cid = reads.find(read => read.agent === "agent-cid")!;
    assert.ok(cid.at - bea.at >= 140, `waited ${cid.at - bea.at} ms`);
    // Tried again on later rounds (here at once: retryMs 0), five times in all, then given up on: done, her id kept.
    const results = [];
    for (let round = 0; round < 4; round++) results.push(await backfillBuilderHistory(db, playing, quick));
    assert.deepEqual(results.map(result => result.state), ["pending", "pending", "pending", "ran"]);
    assert.deepEqual(results.at(-1), { state: "ran", counts: { users: 2, days: 3, messages: 5, pages: (results.at(-1) as any).counts.pages, truncated: 0 }, gaveUp: [BEA] });
    assert.equal(reads.filter(read => read.agent === "agent-bea").length, 5);
    assert.deepEqual((await backfillState()).gaveUp, [BEA]);
    assert.deepEqual(await backfillBuilderHistory(db, playing, quick), { state: "done" });
  } finally {
    [console.log, console.error] = [log, error];
    agent.history = history;
  }
});

test("the daily digest: findings by class, new or ongoing, counts per check, where to start; builder reports grouped; no details", async () => {
  await db.query("delete from ops_findings");
  const now = new Date();
  const since = new Date(now.getTime() - 3600_000);
  const open = async (finding: Finding, openedMinutesAgo: number, resolved = false) => {
    await reconcile(db, [finding]);
    await db.query(`update ops_findings set opened_at = now() - make_interval(mins => $2)${resolved ? ", resolved_at = now() - interval '10 minutes'" : ""} where key = $1`, [finding.key, openedMinutesAgo]);
  };
  await open({ key: "inbox:dropped", check: "inbox_dropped", severity: "critical", summary: "Event inbox: 3 events given up on in the last hour" }, 30, true);
  await open({ key: "app_status:a1", check: "app_status", severity: "warn", summary: "Own app One (@one) is needs_token", detail: { app: "a1" } }, 3000);
  await open({ key: "app_status:a2", check: "app_status", severity: "warn", summary: "Own app Two (@two) is needs_token", detail: { app: "a2" } }, 12);
  await open({ key: "bot_failures:b1", check: "bot_failures", severity: "warn", summary: "@one: 5 of 6 events failed in 15 min", detail: { bot: "b1" } }, 18);
  await open({ key: "funnel:u1", check: "funnel_drop", severity: "warn", once: true, summary: "New user Quiet has not built anything 30 min after signing up" }, 24, true);
  // Resolved before the last digest: not in this one.
  await open({ key: "silent_bot:old", check: "silent_bot", severity: "warn", summary: "@old: no events" }, 1800, true);
  await db.query("update ops_findings set resolved_at = now() - interval '5 hours' where key = 'silent_bot:old'");

  await db.query("insert into users (id, name) values ('300000000000000071', 'Rei'), ('300000000000000072', 'Ines') on conflict do nothing");
  const report = (id: string, owner: string, kind: string, summary: string, minutesAgo = 5) => db.query(
    "insert into issue_reports (id, owner, kind, summary, details, context, created_at) values ($1, $2, $3, $4, 'PRIVATE-DETAILS', '{}', now() - make_interval(mins => $5))",
    [id, owner, kind, summary, minutesAgo]);
  await report("rep_bug_1", "300000000000000071", "bug", "Publishing failed with an error");
  await report("rep_fb_1", "300000000000000071", "feedback", "Add music playback to bots!");
  await report("rep_fb_2", "300000000000000072", "feedback", "please add bots music playback");
  await report("rep_fb_3", "300000000000000072", "feedback", "Dark mode for the editor");
  await report("rep_old", "300000000000000072", "feedback", "Before the last digest", 120);

  const { subject, text } = await digest(db, { since, now, publicUrl });
  assert.match(subject, /daily: 1 platform, 3 user, 1 product, 0 quiet; \d+ signups, \d+ used events, 4 reports/);
  assert.match(text, /Platform faults \(ours; each was emailed as it opened\): 1 new, 0 ongoing/);
  assert.match(text, /new +Event inbox: 3 events given up on in the last hour \(resolved\)\n +→ scripts\/ops\.ts inbox/);
  assert.match(text, /User faults \(a user's own code or app; the owner is who can fix it\): 2 new, 1 ongoing/);
  assert.match(text, /app_status 2 \(1 new\) · bot_failures 1/);
  assert.match(text, /ongoing Own app One \(@one\) is needs_token\n +→ scripts\/ops\.ts apps/);
  assert.match(text, /new +@one: 5 of 6 events failed in 15 min\n +→ scripts\/ops\.ts bot b1/);
  assert.ok(text.indexOf("Own app Two") < text.indexOf("Own app One"), "new ones first");
  assert.match(text, /Product signals \(the funnel, budgets, camel-builder's errors\): 1 new, 0 ongoing/);
  assert.match(text, /Quiet \(probably nothing wrong\): none/);
  assert.match(text, /Builder reports since the last digest: 1 bug, 3 feedback/);
  assert.match(text, /bug +Rei: Publishing failed with an error \[rep_bug_1\]/);
  assert.match(text, /feedback 2x from 2 people: Add music playback to bots!/);
  assert.match(text, /feedback Dark mode for the editor/);
  assert.match(text, /camelRun spend \d{4}-\d{2}: \$/);
  assert.ok(!text.includes("PRIVATE-DETAILS") && !text.includes("Before the last digest"));
  assert.ok(!text.includes(SECRETS.botToken));
  assert.equal(similarKey("Add music playback to bots!"), similarKey("please add bots music playback"));
  assert.notEqual(similarKey("music playback"), similarKey("dark mode"));
  assert.equal(fixFor("builder_budget", { user: "300000000000000071" }), "scripts/ops.ts builder 300000000000000071");

  // sendDigest covers what came since the last one it sent.
  sent.length = 0;
  await db.query("delete from ops_state where key = 'digest_at'");
  await db.query("update ops_state set value = '' where key = 'digest_day'");
  assert.equal(await sendDigest(db, mail, new Date("2026-10-12T15:30:00Z")), true);
  assert.match(sent[0].text, /since 2026-10-11T15:30Z/);
  assert.equal(await sendDigest(db, mail, new Date("2026-10-13T16:00:00Z")), true);
  assert.match(sent[1].text, /since 2026-10-12T15:30Z \(to 2026-10-13T16:00Z\)/);
  // No finding in the digest was emailed on its own, but the platform fault.
  const { rows } = await db.query("select class, emailed_at is not null as emailed from ops_findings");
  assert.ok(rows.every(row => !row.emailed || row.class === "platform_fault"));
  await db.query("delete from ops_findings; delete from issue_reports where id like 'rep_%'");
});

test("a silent bot: only a steady one, silent 1.5 times its usual daily lull while its server is active, or 3 times it", async () => {
  const last = "now() - interval '7 hours'";
  const bot = async (id: string, guild: string, hours: string) => {
    await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [id]);
    await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, '', '{}')", [id]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1)", [id]);
    await db.query("insert into discord_bindings (guild, bot, channels) values ($1, $2, '{}')", [guild, id]);
    await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, channel, at)
      select $1, 1, 'message', true, 1, 'ops-node', $2, ${last} - make_interval(hours => h) from generate_series(0, 167) h where ${hours}`, [id, `ch-${guild}`]);
  };
  await db.query("insert into bot_channels (channel, guild, name) values ('ch-g1', 'g1', 'a'), ('ch-g2', 'g2', 'b'), ('ch-g4', 'g4', 'c')");
  await bot("silent-hourly", "g1", "true");                  // every hour, round the clock: a 7-hour silence is 3x its lull
  await bot("silent-busy-server", "g2", "h % 24 < 21");      // 21 hours a day: a 4-hour lull (7 h is under 3x it), but its server is active
  await bot("quiet-server", "g4", "h % 24 < 21");            // the same, alone in its server: a quiet day, no finding
  await bot("long-lull", "g2", "h % 24 < 4");                // 4 hours a day: a 21-hour lull, so 7 h is its usual quiet, active server or not (#306)
  await bot("rare", "g2", "h % 24 < 2");                     // 2 a day: never steady
  // Another bot in g2 hears people now; a schedule in g4 says nothing of g4.
  await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, channel, at) values
    ('other-g2', 1, 'message', true, 1, 'ops-node', 'ch-g2', now() - interval '1 hour'),
    ('other-g4', 1, 'schedule', true, 1, 'ops-node', 'ch-g4', now() - interval '1 hour')`);
  const silent = (await detect(db)).filter(finding => finding.check === "silent_bot");
  assert.deepEqual(silent.map(finding => finding.key).sort(), ["silent_bot:silent-busy-server", "silent_bot:silent-hourly"]);
  assert.ok(silent.every(finding => classOf(finding) === "quiet"));
  const busy = silent.find(finding => finding.key === "silent_bot:silent-busy-server")!;
  assert.match(busy.summary, /no events for 7 h \(21 a day the week before, longest daily lull about 4 h\); other bots in its servers had events meanwhile/);
  assert.deepEqual([busy.detail!.serverActive, silent.find(finding => finding.key === "silent_bot:silent-hourly")!.detail!.serverActive], [true, false]);
  const ids = ["silent-hourly", "silent-busy-server", "quiet-server", "long-lull", "rare", "other-g2", "other-g4"];
  await db.query("delete from bot_events where bot = any($1)", [ids]);
  await db.query("delete from bot_releases where bot = any($1)", [ids]);
  await db.query("delete from bot_versions where bot = any($1)", [ids]);
  await db.query("delete from discord_bots where bot = any($1)", [ids]);
});

test("dms: DMs with camelBot by UTC day and kind, with their totals and what each kind is; scripts/ops.ts dms prints them", async () => {
  await db.query(`insert into dm_counts (day, kind, count) values
    ((now() at time zone 'utc')::date, 'to_builder', 2), ((now() at time zone 'utc')::date, 'skipped', 1),
    ((now() at time zone 'utc')::date - 3, 'bot_reply', 5), ((now() at time zone 'utc')::date - 20, 'heard', 7)`);
  const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
  const body = await (await ops("dms")).json();
  // The last 30 UTC days by default (as the connector's), today's included, oldest first; a day or kind with none has no row.
  assert.equal(body.days, 30);
  assert.deepEqual(body.rows, [
    { day: day(20), kind: "heard", count: 7 }, { day: day(3), kind: "bot_reply", count: 5 }, { day: day(0), kind: "skipped", count: 1 }, { day: day(0), kind: "to_builder", count: 2 },
  ]);
  assert.deepEqual(body.totals, { heard: 7, bot_reply: 5, skipped: 1, to_builder: 2 });
  assert.deepEqual(body.kinds, DM_KINDS);
  assert.deepEqual((await (await ops("dms?days=14")).json()).totals, { bot_reply: 5, skipped: 1, to_builder: 2 });
  assert.deepEqual([(await (await ops("dms?days=9999")).json()).days, (await (await ops("dms?days=-3")).json()).days, (await (await ops("dms?days=ten")).json()).days], [365, 1, 30]);

  // The command, with the operator's token from its file (a home of its own here) against this node.
  const home = tempDir();
  mkdirSync(join(home, ".config", "camel-bots"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".config", "camel-bots", "ops-token"), `${TOKEN}\n`, { mode: 0o600 });
  const script = fileURLToPath(new URL("../scripts/ops.ts", import.meta.url));
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, ...args], {
    env: { ...process.env, HOME: home, OPS_URL: node.url },
  })).stdout;
  assert.deepEqual(JSON.parse(await cli("dms", "--json")), body);
  assert.equal(JSON.parse(await cli("dms", "--days", "14", "--json")).days, 14);
  const printed = (await cli("dms")).split("\n");
  assert.match(printed.find(line => line.includes("DMs with camelBot"))!, /the last 30 UTC days/);
  // A row per day with a column per kind, then the totals, then what each kind counts.
  const header = printed.find(line => line.trim().startsWith("day "))!.trim().split(/\s+/);
  assert.deepEqual(header, ["day", ...Object.keys(DM_KINDS)]);
  const cells = (first: string) => printed.find(line => line.trim().startsWith(first))!.trim().split(/\s+/);
  const column = (kind: string) => header.indexOf(kind);
  assert.deepEqual([cells(day(20))[column("heard")], cells(day(0))[column("to_builder")], cells(day(0))[column("skipped")], cells(day(0))[column("heard")]], ["7", "2", "1", "0"]);
  assert.deepEqual([cells("total")[column("bot_reply")], cells("total")[column("heard")]], ["5", "7"]);
  assert.ok(printed.some(line => line.trim() === `skipped        ${DM_KINDS.skipped}`), printed.join("\n"));
  assert.ok(!printed.join("\n").includes(TOKEN), "never the token");
});

test("test-servers: daily and window counts, distinct people, team inclusion and the CLI", async () => {
  await db.query(`insert into test_server_counts (day, kind, actor, owner, bot, n) values
    ((now() at time zone 'utc')::date - 2, 'run_copy_auto', 'person', 'copy-ana', 'welcome', 2),
    ((now() at time zone 'utc')::date - 2, 'run_copy_auto', 'person', 'copy-ana', 'roles', 3),
    ((now() at time zone 'utc')::date - 2, 'run_copy_auto', 'builder', 'copy-ana', 'welcome', 4),
    ((now() at time zone 'utc')::date - 2, 'run_made_up', 'person', 'copy-ana', 'welcome', 1),
    ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', 'copy-ana', 'welcome', 5),
    ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', 'copy-ben', 'other', 7),
    ((now() at time zone 'utc')::date, 'run_copy_picked', 'person', 'copy-ana', 'roles', 2),
    ((now() at time zone 'utc')::date, 'run_failed', 'person', 'copy-ben', 'other', 3),
    ((now() at time zone 'utc')::date, 'run_gone', 'person', 'copy-ana', 'welcome', 1),
    ((now() at time zone 'utc')::date, 'run_not_manager', 'person', 'copy-ben', 'other', 1),
    ((now() at time zone 'utc')::date, 'run_made_up', 'builder', 'builder-only', 'builder-bot', 9),
    ((now() at time zone 'utc')::date, 'caught_missing_channel', 'builder', 'copy-ana', 'welcome', 8),
    ((now() at time zone 'utc')::date, 'picker_opened', '', 'picker-only', 'untested', 6),
    ((now() at time zone 'utc')::date, 'future_kind', '', 'picker-only', 'untested', 10),
    ((now() at time zone 'utc')::date - 30, 'run_copy_auto', 'person', 'old-owner', 'old-bot', 11),
    ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', $1, 'team-bot', 100),
    ((now() at time zone 'utc')::date, 'run_copy_auto', 'person', 'pw_copy_test', 'pw-bot', 200)`, [OPS_MCP_USERS[0]]);
  const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
  const count = (n: number, person: number, builder: number, owners = 1, bots = 1) => ({ n, person, builder, owners, bots });
  const body = await (await ops("test-servers")).json();
  assert.equal(body.days, 30);
  assert.equal(body.team, false);
  assert.deepEqual(body.kinds, TEST_SERVER_KINDS);
  assert.deepEqual(body.rows, [
    { day: day(2), kind: "run_copy_auto", ...count(9, 5, 4, 1, 2) },
    { day: day(2), kind: "run_made_up", ...count(1, 1, 0) },
    { day: day(0), kind: "caught_missing_channel", ...count(8, 0, 8) },
    { day: day(0), kind: "future_kind", ...count(10, 0, 0) },
    { day: day(0), kind: "picker_opened", ...count(6, 0, 0) },
    { day: day(0), kind: "run_copy_auto", ...count(12, 12, 0, 2, 2) },
    { day: day(0), kind: "run_copy_picked", ...count(2, 2, 0) },
    { day: day(0), kind: "run_failed", ...count(3, 3, 0) },
    { day: day(0), kind: "run_gone", ...count(1, 1, 0) },
    { day: day(0), kind: "run_made_up", ...count(9, 0, 9) },
    { day: day(0), kind: "run_not_manager", ...count(1, 1, 0) },
  ]);
  assert.deepEqual(body.totals, {
    run_copy_auto: count(21, 17, 4, 2, 3), run_copy_picked: count(2, 2, 0), run_made_up: count(10, 1, 9, 2, 2),
    run_failed: count(3, 3, 0), run_gone: count(1, 1, 0), run_not_manager: count(1, 1, 0),
    caught_missing_channel: count(8, 0, 8), picker_opened: count(6, 0, 0), future_kind: count(10, 0, 0),
  });
  assert.deepEqual(body.people, {
    rows: [{ day: day(2), on_copy: 1, on_made_up: 1, ran: 1 }, { day: day(0), on_copy: 2, on_made_up: 2, ran: 2 }],
    totals: { on_copy: 2, on_made_up: 2, ran: 2 },
  });
  const team = await (await ops("test-servers?team=true")).json();
  assert.equal(team.team, true);
  assert.deepEqual(team.totals.run_copy_auto, count(321, 317, 4, 4, 5));
  assert.deepEqual(team.people.totals, { on_copy: 4, on_made_up: 2, ran: 4 });
  assert.deepEqual(await (await ops("test-servers?team=false")).json(), body);
  const today = await (await ops("test-servers?days=1")).json();
  assert.deepEqual(today.totals.run_copy_auto, count(12, 12, 0, 2, 2));
  assert.equal(today.people.rows.length, 1);
  assert.equal((await (await ops("test-servers?days=31")).json()).totals.run_copy_auto.n, 32);
  assert.deepEqual(await Promise.all(["9999", "-3", "ten"].map(async days => (await (await ops(`test-servers?days=${days}`)).json()).days)), [365, 1, 30]);

  const cliHome = tempDir();
  mkdirSync(join(cliHome, ".config", "camel-bots"), { recursive: true, mode: 0o700 });
  writeFileSync(join(cliHome, ".config", "camel-bots", "ops-token"), `${TOKEN}\n`, { mode: 0o600 });
  const script = fileURLToPath(new URL("../scripts/ops.ts", import.meta.url));
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", script, "test-servers", ...args], {
    env: { ...process.env, HOME: cliHome, OPS_URL: node.url },
  })).stdout;
  assert.deepEqual(JSON.parse(await cli("--json")), body);
  assert.deepEqual(JSON.parse(await cli("--team", "--json")), team);
  assert.deepEqual(JSON.parse(await cli("--days", "1", "--json")), today);
  const printed = (await cli()).split("\n");
  const header = printed.find(line => line.trim().startsWith("day "))!.trim().split(/\s+/);
  assert.deepEqual(header, ["day", ...Object.keys(TEST_SERVER_KINDS).filter(kind => body.totals[kind]), "future_kind"]);
  const cells = (first: string) => printed.find(line => line.trim().startsWith(first))!.trim().split(/\s+/);
  assert.equal(cells(day(2))[header.indexOf("run_copy_auto")], "9");
  assert.equal(cells(day(2))[header.indexOf("picker_opened")], "0");
  assert.equal(cells("total")[header.indexOf("run_copy_auto")], "21");
  assert.ok(printed.some(line => /^kind\s+n\s+person\s+builder\s+owners\s+bots$/.test(line.trim())));
  assert.ok(printed.some(line => /^day\s+on a copy\s+made-up\s+ran$/.test(line.trim())));
  assert.ok(printed.some(line => /^all 30 days\s+2\s+2\s+2$/.test(line.trim())), "distinct people over the window");
  for (const [kind, what] of Object.entries(TEST_SERVER_KINDS)) assert.ok(printed.includes(`  ${kind}  ${what}`));
  assert.ok(!printed.join("\n").includes(TOKEN), "never the token");
});

test("ops block and unblock stop the bot everywhere and audit the CLI operator and reason", async () => {
  const bot = "b1000000000000001";
  await db.query("insert into discord_bots (bot,name) values ($1,'kickoff')", [bot]);
  await db.query("insert into app_bots (bot,owner) values ($1,$2)", [bot,ANA.id]);
  await db.query("insert into bot_versions (bot,version,script,manifest) values ($1,1,'','{}')", [bot]);
  await db.query("insert into bot_releases (bot,version) values ($1,1)", [bot]);
  const home = tempDir();
  mkdirSync(join(home,".config","camel-bots"), { recursive: true });
  writeFileSync(join(home,".config","camel-bots","ops-token"), TOKEN, { mode: 0o600 });
  const script = fileURLToPath(new URL("../scripts/ops.ts", import.meta.url));
  const cli = async (...args: string[]) => JSON.parse((await promisify(execFile)(process.execPath,
    ["--experimental-strip-types", script, ...args, "--as", "On call", "--json"], { env: { ...process.env, HOME: home, OPS_URL: node.url } })).stdout);
  const ownerPage = () => fetch(`${node.url}/api/bots/${bot}`, { headers: { cookie } }).then(r => r.json());
  const unpause = () => fetch(`${node.url}/api/bots/${bot}`, { method: "PATCH",
    headers: { cookie, "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" }, body: JSON.stringify({ paused: false }) });
  const write = { method: "POST", body: JSON.stringify({ bot, reason: "No consent", by: "Test" }) };
  assert.equal((await ops("block", null, write)).status, 401);
  assert.deepEqual(await cli("block", "kickoff", "Unsolicited", "DMs"), { bot, blocked: true });
  const notice = "Stopped by the camelBots team: Unsolicited DMs. Write to support@camelai.com if you think this is a mistake.";
  const page = await ownerPage();
  assert.deepEqual([page.teamBlock, page.status], [notice, "paused"]);
  assert.deepEqual((await db.query("select team_block_by, team_block_at is not null as dated from app_bots where bot=$1", [bot])).rows,
    [{ team_block_by: "On call", dated: true }]);
  assert.equal((await unpause()).status, 409);
  assert.equal((await ops("block", TOKEN, write)).status, 409);
  await assert.rejects(node.versions.release(bot,1), { message: notice });
  await assert.rejects(node.directory.setApp(bot,APP), { message: notice });
  await assert.rejects(node.directory.leaveApp(bot), { message: notice });
  const now = Date.now();
  assert.deepEqual(await node.dispatcher.dispatch({ kind: "schedule", bot, guild: null, channel: null, user: null, name: "tick", at: now, scheduledAt: now, firedAt: now }),
    { ran: false, reason: notice, skipped: true });
  assert.deepEqual(await cli("unblock",bot), { bot, blocked: false });
  assert.equal((await ownerPage()).teamBlock, undefined);
  assert.deepEqual((await db.query("select kind, person, via, detail from bot_changes where bot=$1 order by id", [bot])).rows,
    ["team_blocked","team_unblocked"].map(kind => ({ kind, person: "On call", via: "operator", detail: { reason: "Unsolicited DMs" } })));
  assert.equal((await db.query("select paused from app_bots where bot=$1", [bot])).rows[0].paused, false);
  await db.query("update app_bots set paused=true where bot=$1", [bot]);
  await cli("block",bot,"Review");
  await cli("unblock",bot);
  assert.equal((await ownerPage()).status, "paused");
  assert.equal((await unpause()).status, 200);
});
