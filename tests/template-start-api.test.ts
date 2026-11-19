// Real API, drafts, copy records and snapshot save. The operator runs this with PostgreSQL and v8-exec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createNode, type BotsNode } from "../src/app/node.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { Bots, TEMPLATE, sourceHash } from "../src/api/bots.ts";
import { Drafts, DraftWriteError } from "../src/api/drafts.ts";
import { planTemplate } from "../src/templates/draft.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { startSignIn, callback, sessionOf, signIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const USERS = { ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null }, bo: { id: "300000000000000002", username: "bo", global_name: "Bo", avatar: null } };

test("a template page signs in, copies and saves once; copy/save failures fall back and demos are best effort", { skip, timeout: 180_000 }, async () => {
  const { pool } = await testDatabase(), db = pool();
  const discord = await new FakeRest().start(), camelRun = await fakeCamelRun(), v8 = new V8Exec({ prespawn: 1 });
  let node: BotsNode | undefined;
  discord.handler = async req => {
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `test-${user}`, refresh_token: `test-refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer test-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.path === "/users/@me/guilds") return { body: [] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };
  try {
    node = await createNode({
      node: "template-start-test", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "test", pool: v8,
      discord: { token: "test-bot", applicationId: "900000000000000001", publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
      camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
      web: { publicUrl: "https://bots.example", clientSecret: "test", sessionSecret: "a-test-session-secret-at-least-32-characters", oauthBase: "https://discord.test" },
      templateStarts: "on",
    });
    const base = node.url;
    const begun = await startSignIn(base, "/new?for=dnd&add=crits,unknown");
    assert.equal((await db.query("select next from oauth_states where state = $1", [begun.state])).rows[0].next, "/new?for=dnd&add=crits,unknown");
    assert.equal((await db.query("select count(*)::int n from template_starts")).rows[0].n, 0);
    const signed = await callback(base, begun, `ana:${begun.state}`);
    const ana = sessionOf(signed)!, bo = await signIn(base, "bo");
    const location = signed.headers.get("location")!;
    assert.match(location, /^\/new\?start=[A-Za-z0-9_-]{32}$/);
    const id = location.split("=")[1];
    const call = async (cookie: string, method: string, path: string, input?: unknown) => {
      const response = await fetch(`${base}${path}`, { method, redirect: "manual", headers: { cookie,
        ...(input ? { "x-requested-with": "fetch", "content-type": "application/json", origin: "https://bots.example" } : {}) },
        ...(input ? { body: JSON.stringify(input) } : {}) });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    const input = { name: "clatter", description: "Dice for our game", avatarEmoji: "🎲", avatarColor: "#5865f2", pickedMessage: "Cheer for critical rolls." };
    assert.deepEqual((await call(ana, "GET", `/api/template-starts/${id}`)).body, { slug: "dnd", picks: ["crits", "unknown"], arm: "template", botId: null });
    assert.equal((await call(bo, "GET", `/api/template-starts/${id}`)).status, 404);
    assert.equal((await call(bo, "POST", `/api/template-starts/${id}/start`, input)).status, 404);
    const both = await Promise.all([call(ana, "POST", `/api/template-starts/${id}/start`, input), call(ana, "POST", `/api/template-starts/${id}/start`, input)]);
    const made = both.find(result => result.status === 201)!;
    assert.ok(made, JSON.stringify(both));
    assert.deepEqual([made.body.created, made.body.templated, made.body.bot.app], [true, true, null]);
    const other = both.find(result => result !== made)!;
    assert.ok(other.status === 409 && other.body.error.code === "start_starting" || other.status === 200 && !other.body.created);
    const again = await call(ana, "POST", `/api/template-starts/${id}/start`, input);
    assert.equal(again.status, 200);
    assert.deepEqual([again.body.bot.id, again.body.created, again.body.templated], [made.body.bot.id, false, true]);
    const plan = await planTemplate({ "bot.ts": TEMPLATE }, ["dice"], { starter: TEMPLATE });
    const saved = (await db.query("select saved_hash, saved_snapshot from app_bots where bot = $1", [made.body.bot.id])).rows[0];
    assert.equal(saved.saved_hash, sourceHash(plan.writes));
    assert.ok(saved.saved_snapshot);
    const copies = (await db.query("select path from bot_template_files where bot = $1 order by path", [made.body.bot.id])).rows.map(row => row.path);
    // The template's own files: its modules' code, and dice's dashboard page.
    assert.deepEqual(copies, Object.keys(plan.writes).filter(path => path.startsWith("lib/") || path.startsWith("ui/")).sort());
    assert.equal((await db.query("select count(*)::int n from bot_versions where bot = $1", [made.body.bot.id])).rows[0].n, 0);
    assert.equal(camelRun.runs.length, 0, "no AI for creation or demo");
    const shown = (await call(ana, "GET", "/api/builder")).body.templateStart;
    assert.match(shown.madeAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual(shown, { id, bot: made.body.bot.id, slug: "dnd", picks: ["crits", "unknown"], madeAt: shown.madeAt });

    const newStart = async () => {
      const response = await fetch(`${base}/new?for=dnd`, { redirect: "manual", headers: { cookie: ana } });
      return response.headers.get("location")!.split("=")[1];
    };
    const write = Drafts.prototype.write;
    Drafts.prototype.write = async function(bot, files) {
      const first = files.find(file => file.path.startsWith("lib/"))!;
      const result = await write.call(this, bot, [first]);
      throw new DraftWriteError("bot.ts", "test write failure", result.written, files.filter(file => file !== first).map(file => file.path));
    };
    try {
      const failed = await call(ana, "POST", `/api/template-starts/${await newStart()}/start`, input);
      assert.equal(failed.status, 201);
      assert.equal(failed.body.templated, false);
      assert.notEqual(failed.body.bot.name, "clatter", "the free name is numbered");
      assert.equal((await db.query("select count(*)::int n from bot_template_files where bot = $1", [failed.body.bot.id])).rows[0].n, 1, "partial copies recorded");
      assert.equal((await db.query("select saved_snapshot from app_bots where bot = $1", [failed.body.bot.id])).rows[0].saved_snapshot, null);
    } finally { Drafts.prototype.write = write; }
    const save = Bots.prototype.saveDraft;
    Bots.prototype.saveDraft = async () => { throw new Error("test save failure"); };
    try {
      const failed = await call(ana, "POST", `/api/template-starts/${await newStart()}/start`, input);
      assert.equal(failed.status, 201);
      assert.equal(failed.body.templated, false);
      assert.equal((await db.query("select saved_snapshot from app_bots where bot = $1", [failed.body.bot.id])).rows[0].saved_snapshot, null);
    } finally { Bots.prototype.saveDraft = save; }
    const preview = Bots.prototype.preview;
    let actor: string | undefined;
    Bots.prototype.preview = async (_user, _bot, _input, options) => { actor = options?.actor; throw new Error("test demo failure"); };
    try {
      const result = await call(ana, "POST", `/api/template-starts/${await newStart()}/start`, input);
      assert.equal(result.status, 201);
      assert.equal(result.body.templated, true);
      assert.equal(actor, "builder");
    } finally { Bots.prototype.preview = preview; }
  } finally {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  }
});
