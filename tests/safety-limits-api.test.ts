// A bot's safety limits (src/shared/safety-limits.ts, migrations/137): its owner or an editor can raise them for that bot alone through
// the web API (PUT /api/bots/:id/safety-limits: Settings → Safety limits), within their ceilings, recorded with
// who and when and every change kept; all at the defaults sets it back; other users cannot, and camel-builder's update_bot
// has no field for them. The host's directory reads them (the moderation rate and breaker against them:
// tests/moderation-breaker.test.ts). A real node on Postgres, Discord faked at its HTTP boundary.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { PgBotDirectory } from "../src/discord/pg-directory.ts";
import { SAFETY_DEFAULTS } from "../src/shared/safety-limits.ts";
import * as S from "../src/api/schemas.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
};
const publicUrl = "https://bots.example";

test("safety limits: its owner or an editor can raise them for that bot, within their ceilings, recorded with who and when; back to the defaults; nobody else", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  discord.handler = async req => {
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
    node: "safety-limits-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  });
  const base = node.url;
  const [ana, bo] = [await signInAt(base, "ana"), await signInAt(base, "bo")];
  const api = async (cookie: string | null, method: string, path: string, json?: unknown, headers: Record<string, string> = { "x-requested-with": "fetch", origin: publicUrl }) => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(method !== "GET" ? headers : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const directory = new PgBotDirectory(db);

  const made = await api(ana, "POST", "/api/bots", { name: "guard", description: "Stops raids" });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const bot = made.body.id as string;
  // On the defaults: nothing of its own.
  assert.equal(made.body.safetyLimits, undefined);
  assert.equal(await directory.safetyLimits(bot), null);

  // Raised: 300 a minute, 25 channels.
  const raised = { ...SAFETY_DEFAULTS, moderationPerMinute: 300, breaker: { ...SAFETY_DEFAULTS.breaker, channels: 25 } };
  const put = await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, raised);
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const { setAt, ...shown } = put.body.safetyLimits;
  assert.deepEqual(shown, { ...raised, setBy: USERS.ana.id });
  assert.ok(Math.abs(Date.parse(setAt) - Date.now()) < 60_000);
  assert.deepEqual((await api(ana, "GET", `/api/bots/${bot}`)).body.safetyLimits.breaker.channels, 25);
  assert.deepEqual(await directory.safetyLimits(bot), raised);

  // Past a ceiling, below the default, or not whole: refused, nothing changed.
  for (const wrong of [
    { ...raised, moderationPerMinute: 301 }, { ...raised, moderationPerMinute: 1001 }, { ...raised, moderationPerMinute: 119 }, { ...raised, breaker: { ...raised.breaker, members: 101 } },
    { ...raised, breaker: { ...raised.breaker, messages: 500.5 } }, { moderationPerMinute: 60 },
  ]) {
    const refused = await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, wrong);
    assert.deepEqual([refused.status, refused.body.error.code], [400, "invalid_request"], JSON.stringify(wrong));
  }
  assert.deepEqual(await directory.safetyLimits(bot), raised);

  // Someone else's bot isn't found; signed out, 401; another site's form, refused.
  assert.equal((await api(bo, "PUT", `/api/bots/${bot}/safety-limits`, SAFETY_DEFAULTS)).status, 404);
  assert.equal((await api(null, "PUT", `/api/bots/${bot}/safety-limits`, SAFETY_DEFAULTS)).status, 401);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, SAFETY_DEFAULTS, {})).status, 403);
  assert.deepEqual(await directory.safetyLimits(bot), raised);
  // camel-builder's update_bot sends S.UpdateBot, which has no safety limits: only its signed-in owner and editors can change them.
  assert.equal(Object.keys(S.UpdateBot.shape).some(key => /safety|limit|breaker|queue/i.test(key)), false);

  // On its own Discord app it goes to 1,000; moved back to the camel app, the row stays, and past 300 is refused again.
  await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1, $2, $1, 'Own', 'k', 't', 'ready')", ["500000000000000077", USERS.ana.id]);
  await db.query("update discord_bots set app = $1 where bot = $2", ["500000000000000077", bot]);
  const most = { ...raised, moderationPerMinute: 1000 };
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, most)).status, 200);
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, { ...raised, moderationPerMinute: 1001 })).status, 400);
  await db.query("update discord_bots set app = null where bot = $1", [bot]);
  assert.deepEqual(await directory.safetyLimits(bot), most);
  assert.match((await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, most)).body.error.message, /from 120 to 300 on the camel app \(1000 on its own Discord app\)/);
  // Waiting turned off, and nothing else: kept, though nothing is raised.
  const noWait = { ...SAFETY_DEFAULTS, queue: false };
  assert.equal((await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, noWait)).body.safetyLimits.queue, false);
  assert.deepEqual(await directory.safetyLimits(bot), noWait);

  // All at the defaults: back on them, and the row goes.
  const back = await api(ana, "PUT", `/api/bots/${bot}/safety-limits`, SAFETY_DEFAULTS);
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(back.body.safetyLimits, undefined);
  assert.equal(await directory.safetyLimits(bot), null);
  await db.query("insert into bot_shares (bot) values ($1)", [bot]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot, USERS.bo.id]);
  const editor = await api(bo, "PUT", `/api/bots/${bot}/safety-limits`, raised);
  assert.equal(editor.status, 200);
  assert.equal(editor.body.safetyLimits.setBy, USERS.bo.id);
  // Every change kept, with who.
  const { rows } = await db.query("select limits, set_by from bot_safety_limit_changes where bot = $1 order by id", [bot]);
  assert.deepEqual(rows, [...[raised, most, noWait, null].map(limits => ({ limits, set_by: USERS.ana.id })), { limits: raised, set_by: USERS.bo.id }]);
});
