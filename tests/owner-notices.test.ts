// Telling owners their own app's bot went offline (src/ops/owner-notices.ts; docs/operations/owner-notices.md): sign-in
// keeps a verified email, the owner can turn the notices off, an app down for 10 minutes is one incident with one DM and
// one email (50007 and 50278 recorded as unreachable, not retried; failures retried three times), a note when it's back,
// the dry run (/ops/notices) lists who would be told without sending or writing anything, and an owner no notice
// reached is `unreached` until the web app shows them (/api/me/problems). A real node on Postgres, with Discord and
// camelRun faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createNode, type BotsNode } from "../src/app/index.ts";
import type { OutgoingMail } from "../src/api/issue-reports.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { incidentReach, maskEmail, offlineNotice, OwnerNotices, reachSummary, tokenPageUrl } from "../src/ops/owner-notices.ts";
import { digest } from "../src/ops/watcher.ts";
import { health } from "../src/ops/queries.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { randomBytes } from "node:crypto";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000002";
const publicUrl = "https://bots.example";
const TOKEN = "ops-token-of-the-operator-0123456789abcdef";
const USERS = {
  ana: { id: "300000000000000011", username: "ana", global_name: "Ana", avatar: null, email: "ana@example.com", verified: true },
  bo: { id: "300000000000000012", username: "bo", global_name: "Bo", avatar: null, email: "bo@example.com", verified: false },
  cy: { id: "300000000000000013", username: "cy", global_name: "Cy", avatar: null },
} as const;
type Name = keyof typeof USERS;

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
/** What a DM to each user gets back from Discord: ok, 50007, 50278 (no server shared with camel), or an error. */
const dmAnswer: Record<string, "ok" | "closed" | "no_mutual" | "error"> = {};
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`) as Name | undefined;
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "POST" && req.path === "/users/@me/channels") return { body: { id: `dm${req.body.recipient_id}` } };
  const dm = /^\/channels\/dm(\d+)\/messages$/.exec(req.path)?.[1];
  if (req.method === "POST" && dm) {
    const answer = dmAnswer[dm] ?? "ok";
    if (answer === "closed") return { status: 403, body: { code: 50007, message: "Cannot send messages to this user" } };
    if (answer === "no_mutual") return { status: 403, body: { code: 50278, message: "Cannot send messages to this user due to having no mutual guilds" } };
    if (answer === "error") return { status: 400, body: { code: 50035, message: "Invalid Form Body" } };
    return { body: { id: discord.nextId() } };
  }
  const member = new RegExp(`^/guilds/${GUILD}/members/(\\d+)$`).exec(req.path)?.[1];
  if (req.method === "GET" && member) return member === USERS.ana.id ? { body: { user: { id: member } } } : { status: 404, body: { code: 10007, message: "Unknown Member" } };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const sent: OutgoingMail[] = [];
const mailer = { async send(message: OutgoingMail) { sent.push(message); } };
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "notices-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  issueReports: { to: "support@example.com", from: "camel-bots@mail.example.com", mailer },
  ops: { token: TOKEN, watch: false },
  ownerNotices: { send: true, watch: false },
});
const notices = node.ownerNotices!;
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = async (name: Name) => {
  const state = new URL((await fetch(`${node.url}/auth/discord`, { redirect: "manual" })).headers.get("location")!).searchParams.get("state")!;
  return (await fetch(`${node.url}/auth/discord/callback?code=${name}:${state}&state=${state}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
};
const problems = async (cookie: string) => (await fetch(`${node.url}/api/me/problems`, { headers: { cookie } })).json() as Promise<any>;
const dismiss = (cookie: string, id: string) => fetch(`${node.url}/api/me/problems/${id}/dismiss`, { method: "POST", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl } });
const me = async (cookie: string, patch?: unknown) => (await fetch(`${node.url}/api/me`, patch === undefined ? { headers: { cookie } } : {
  method: "PATCH", headers: { cookie, "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" }, body: JSON.stringify(patch),
})).json() as Promise<any>;

const cookies = { ana: await signIn("ana"), bo: await signIn("bo"), cy: await signIn("cy") };
await db.query("insert into discord_guilds (guild, name, installed) values ($1, 'Camel HQ', true)", [GUILD]);

/** An own app of `owner`'s running a bot, down (`status`) since `minutes` ago. */
let next = 0;
async function downApp(owner: Name, minutes: number, status: "needs_token" | "disabled" | "ready" = "needs_token", gateway: string | null = "offline") {
  next++;
  const app = `6000000000000000${String(next).padStart(2, "0")}`, bot = `b${String(next).padStart(16, "0")}`;
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, $2, '{}')", [bot, `bot${next}`]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, USERS[owner].id]);
  await db.query(`insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status, gateway_state, gateway_since, updated_at)
    values ($1, $2, '1', $3, 'ab', 'sealed', $4, $5, now() - make_interval(mins => $6), now() - make_interval(mins => $6))`, [app, USERS[owner].id, `App${next}`, status, gateway, minutes]);
  await db.query("update discord_bots set app = $1 where bot = $2", [app, bot]);
  return { app, bot, name: `bot${next}`, appName: `App${next}` };
}
const ledger = async (app: string) => (await db.query("select kind, channel, result from owner_notices where app = $1 order by id", [app])).rows;
const dmsTo = (user: string) => discord.requests.filter(req => req.method === "POST" && req.path === `/channels/dm${user}/messages`);
const reset = async () => {
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected'");
  await notices.track();
  await db.query("delete from owner_notices; delete from app_incidents; update discord_bots set app = null; delete from discord_apps");
  sent.length = 0;
  discord.requests.length = 0;
};

test("sign-in keeps the email Discord verified, and /api/me turns the notices off and on", async () => {
  const { rows } = await db.query("select id, email, notify_offline from users order by id");
  assert.deepEqual(rows, [
    { id: USERS.ana.id, email: "ana@example.com", notify_offline: true },
    { id: USERS.bo.id, email: null, notify_offline: true },
    { id: USERS.cy.id, email: null, notify_offline: true },
  ]);
  assert.deepEqual(await me(cookies.ana), { id: USERS.ana.id, name: "Ana", avatarUrl: null, email: "ana@example.com", notifyOffline: true, ops: false });
  assert.equal((await me(cookies.ana, { notifyOffline: false })).notifyOffline, false);
  assert.equal((await me(cookies.ana)).notifyOffline, false);
  assert.equal((await me(cookies.ana, { notifyOffline: true })).notifyOffline, true);
  assert.equal((await me(cookies.ana, { notifyOffline: "no" })).error.code, "invalid_request");
  // Signing in again without an email (no scope) keeps the one there.
  await db.query("update users set email = 'kept@example.com' where id = $1", [USERS.cy.id]);
  await signIn("cy");
  assert.equal((await db.query("select email from users where id = $1", [USERS.cy.id])).rows[0].email, "kept@example.com");
  await db.query("update users set email = null where id = $1", [USERS.cy.id]);
});

test("an app down 10 minutes: its owner gets one DM and one email, then one note when it's back", async () => {
  await reset();
  const app = await downApp("ana", 11);
  await notices.run();
  const [dm] = dmsTo(USERS.ana.id);
  const text: string = dm.body.content;
  assert.match(text, new RegExp(`Discord reset the bot token of your app ${app.appName}`));
  assert.ok(text.includes(`https://discord.com/developers/applications/${app.app}/bot`));
  assert.ok(text.includes(tokenPageUrl(publicUrl, app.bot)));
  assert.match(text, /Never paste your token in Discord or in a chat\./);
  assert.equal(dm.body.flags, 1 << 2);
  assert.deepEqual(dm.body.allowed_mentions, { parse: [] });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ["ana@example.com"]);
  assert.match(sent[0].subject, new RegExp(`@${app.name} is offline: Discord reset ${app.appName}'s token`));
  assert.deepEqual(await ledger(app.app), [{ kind: "offline", channel: "dm", result: "sent" }, { kind: "offline", channel: "email", result: "sent" }]);

  // Still down: nothing more.
  await notices.run();
  assert.equal(dmsTo(USERS.ana.id).length, 1);
  assert.equal(sent.length, 1);

  // Back: one note on each channel that was told, once.
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected' where application_id = $1", [app.app]);
  await notices.run();
  await notices.run();
  assert.equal(dmsTo(USERS.ana.id).length, 2);
  assert.match(dmsTo(USERS.ana.id)[1].body.content, /is back online/);
  assert.equal(sent.length, 2);
  assert.match(sent[1].subject, /is back online/);
  assert.deepEqual((await ledger(app.app)).slice(2), [{ kind: "recovered", channel: "dm", result: "sent" }, { kind: "recovered", channel: "email", result: "sent" }]);

  // Down again within 6 hours: a new incident, but they were just told: skipped.
  await db.query("update discord_apps set status = 'needs_token', updated_at = now() - interval '20 minutes' where application_id = $1", [app.app]);
  await notices.run();
  assert.equal(dmsTo(USERS.ana.id).length, 2);
  assert.deepEqual((await ledger(app.app)).slice(4), [{ kind: "offline", channel: "dm", result: "skipped" }, { kind: "offline", channel: "email", result: "skipped" }]);
});

test("not before 10 minutes; nothing while opted out; a moved bot closes quietly", async () => {
  await reset();
  const fresh = await downApp("ana", 3);
  await notices.run();
  assert.equal(dmsTo(USERS.ana.id).length, 0);
  assert.deepEqual(await ledger(fresh.app), []);

  await db.query("update users set notify_offline = false where id = $1", [USERS.ana.id]);
  await db.query("update discord_apps set updated_at = now() - interval '15 minutes' where application_id = $1", [fresh.app]);
  await db.query("update app_incidents set since = now() - interval '15 minutes' where app = $1", [fresh.app]);
  await notices.run();
  assert.equal(dmsTo(USERS.ana.id).length, 0);
  assert.equal(sent.length, 0);
  assert.deepEqual(await ledger(fresh.app), [{ kind: "offline", channel: "dm", result: "skipped" }, { kind: "offline", channel: "email", result: "skipped" }]);
  await db.query("update users set notify_offline = true where id = $1", [USERS.ana.id]);

  // Its bot moved off the app: closed, not recovered, so no back-online note.
  await db.query("update discord_bots set app = null where bot = $1", [fresh.bot]);
  await notices.run();
  const { rows: [incident] } = await db.query("select resolved_at is not null as resolved, recovered from app_incidents where app = $1", [fresh.app]);
  assert.deepEqual(incident, { resolved: true, recovered: false });
});

test("a DM Discord refuses (50007) is recorded once as unreachable; other failures are tried three times", async () => {
  await reset();
  dmAnswer[USERS.bo.id] = "closed";
  dmAnswer[USERS.cy.id] = "error";
  const closed = await downApp("bo", 30, "ready", "offline");
  const failing = await downApp("cy", 30, "disabled", null);
  for (let round = 0; round < 5; round++) await notices.run();
  assert.equal(dmsTo(USERS.bo.id).length, 1);
  assert.deepEqual(await ledger(closed.app), [{ kind: "offline", channel: "dm", result: "unreachable" }]);
  assert.equal(dmsTo(USERS.cy.id).length, 3);
  assert.deepEqual(await ledger(failing.app), Array(3).fill({ kind: "offline", channel: "dm", result: "failed" }));
  // No emails: neither has a verified one.
  assert.equal(sent.length, 0);
  // A gateway that's offline says why; an app turned off says so.
  assert.match(dmsTo(USERS.bo.id)[0].body.content, /can't connect to Discord/);
  assert.match(dmsTo(USERS.cy.id)[0].body.content, /is turned off/);
  delete dmAnswer[USERS.bo.id];
  delete dmAnswer[USERS.cy.id];
});

test("the dry run lists who would be told and how, and sends and writes nothing", async () => {
  await reset();
  const ana = await downApp("ana", 12);
  const bo = await downApp("bo", 2, "ready", "reconnecting");
  const ops = await fetch(`${node.url}/ops/notices`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(ops.status, 200);
  const body = await ops.json() as any;
  assert.equal(body.sending, true);
  const byApp = new Map(body.notices.map((notice: any) => [notice.app.id, notice]));
  const first = byApp.get(ana.app) as any;
  assert.equal(first.due, true);
  assert.equal(first.reason, "needs_token");
  assert.deepEqual(first.dm, { state: "would_send", reach: { likely: true, why: "shares a server with camel (Camel HQ)" } });
  assert.deepEqual(first.email, { state: "would_send", address: "a**@example.com" });
  assert.equal(first.message.text, offlineNotice({ ...ana, botName: ana.name, reason: "needs_token", detail: null }, publicUrl).text);
  const second = byApp.get(bo.app) as any;
  assert.equal(second.due, false);
  assert.equal(second.dm.reach.likely, false);
  assert.match(second.dm.reach.why, /in none of camel's 1 servers/);
  assert.deepEqual(second.email, { state: "no_email" });
  // Nothing sent, nothing written.
  assert.equal(discord.requests.filter(req => req.method === "POST").length, 0);
  assert.equal(sent.length, 0);
  assert.equal((await db.query("select count(*)::int as n from app_incidents")).rows[0].n, 0);
  assert.equal(maskEmail("someone.long@example.com"), "s******@example.com");
});

test("with sending off, incidents are kept and nothing is sent", async () => {
  await reset();
  const app = await downApp("ana", 30);
  const ownership = { holds: () => true, acquire: async () => ({ claim: {} }) } as any;
  const quiet = new OwnerNotices({ db, ownership, rest: undefined as any, publicUrl, send: false, mail: { mailer, from: "x@example.com" } });
  const result = await quiet.run();
  assert.equal(result?.sent, 0);
  assert.equal(dmsTo(USERS.ana.id).length, 0);
  assert.equal(sent.length, 0);
  assert.equal((await db.query("select count(*)::int as n from app_incidents where app = $1 and resolved_at is null", [app.app])).rows[0].n, 1);
});

test("50278 (no server shared with camel) is final too, and not tried again for another incident within a day", async () => {
  await reset();
  dmAnswer[USERS.bo.id] = "no_mutual";
  const first = await downApp("bo", 30);
  for (let round = 0; round < 3; round++) await notices.run();
  assert.equal(dmsTo(USERS.bo.id).length, 1);
  assert.deepEqual(await ledger(first.app), [{ kind: "offline", channel: "dm", result: "unreachable" }]);
  const { rows: [row] } = await db.query("select detail from owner_notices where app = $1", [first.app]);
  // The code is kept, said once ("POST /channels/…", not "POST POST").
  assert.match(row.detail, /^Discord POST \/channels\/\S+\/messages failed: 403 \(50278\) Cannot send messages to this user due to having no mutual guilds/);

  // Another of their apps goes down: Discord isn't asked again.
  const second = await downApp("bo", 30, "disabled", null);
  await notices.run();
  assert.equal(dmsTo(USERS.bo.id).length, 1);
  assert.deepEqual(await ledger(second.app), [{ kind: "offline", channel: "dm", result: "unreachable" }]);
  const { rows: [skipped] } = await db.query("select detail from owner_notices where app = $1", [second.app]);
  assert.match(skipped.detail, /^not tried: Discord refused a DM to them in the last 24 hours \(Discord POST .*50278/);

  // A day later it is tried again.
  await db.query("update owner_notices set at = at - interval '25 hours' where user_id = $1", [USERS.bo.id]);
  await db.query("update app_incidents set resolved_at = now(), recovered = false where app = $1", [second.app]);
  await db.query("update discord_apps set updated_at = now() - interval '30 minutes' where application_id = $1", [second.app]);
  await notices.run();
  assert.equal(dmsTo(USERS.bo.id).length, 2);
  delete dmAnswer[USERS.bo.id];
});

test("an owner camel can't DM and has no email for is unreached, until the web app shows them; in the digest and health", async () => {
  await reset();
  dmAnswer[USERS.cy.id] = "no_mutual";
  dmAnswer[USERS.bo.id] = "error";
  const cy = await downApp("cy", 30);
  const bo = await downApp("bo", 30, "disabled", null);
  const ana = await downApp("ana", 30);
  const fresh = await downApp("ana", 2);
  const reachOf = async () => new Map((await incidentReach(db, true)).map(row => [row.app, row.reach]));
  // Before any round: no incidents.
  assert.equal((await reachOf()).size, 0);
  await notices.run();
  let reach = await reachOf();
  assert.equal(reach.get(cy.app), "unreached");
  // A failure that isn't final: tried again, waiting until the third.
  assert.equal(reach.get(bo.app), "waiting");
  assert.equal(reach.get(ana.app), "told");
  assert.equal(reach.get(fresh.app), "waiting");
  await notices.run();
  await notices.run();
  reach = await reachOf();
  assert.equal(reach.get(bo.app), "unreached");
  assert.deepEqual(await reachSummary(db, true), { down: 4, unreached: 2, unreachedOwners: 2 });

  // The operator's views: the dry run, the digest, the dashboard's health.
  const plan = await (await fetch(`${node.url}/ops/notices`, { headers: { authorization: `Bearer ${TOKEN}` } })).json() as any;
  const planned = new Map(plan.notices.map((notice: any) => [notice.app.id, notice]));
  assert.equal((planned.get(cy.app) as any).reach, "unreached");
  assert.match((planned.get(cy.app) as any).dm.detail, /\(50278\)/);
  assert.equal((planned.get(ana.app) as any).reach, "told");
  assert.deepEqual((await health(db)).ownerNotices, { down: 4, unreached: 2, unreachedOwners: 2 });
  assert.match((await digest(db)).text, /Own apps down: 4\. Owners not reached \(camel can't DM them, no email\): 2 \(scripts\/ops\.ts notices\)\./);

  // Cy opens the site: the banner shows it, and that reaches them.
  const shown = await problems(cookies.cy);
  assert.deepEqual(shown, [{ id: shown[0].id, bot: { id: cy.bot, name: cy.name }, app: { id: cy.app, name: cy.appName }, reason: "needs_token", since: shown[0].since, detail: null, state: "down" }]);
  assert.equal((await reachOf()).get(cy.app), "told");
  assert.deepEqual(await ledger(cy.app), [{ kind: "offline", channel: "dm", result: "unreachable" }, { kind: "offline", channel: "app", result: "sent" }]);
  // Shown again: recorded once.
  await problems(cookies.cy);
  assert.equal((await ledger(cy.app)).length, 2);
  assert.equal((await reachSummary(db, true)).unreachedOwners, 1);
  delete dmAnswer[USERS.cy.id];
  delete dmAnswer[USERS.bo.id];
});

test("/api/me/problems: only the owner's own bots; dismissable only once it's back; nothing when nothing is wrong", async () => {
  await reset();
  assert.deepEqual(await problems(cookies.ana), []);
  const token = await downApp("ana", 30);
  const offline = await downApp("ana", 30, "ready", "reconnecting");
  await db.query("update discord_apps set gateway_detail = 'Discord closed the connection' where application_id = $1", [offline.app]);
  const others = await downApp("bo", 30);
  await notices.track();

  const shown = await problems(cookies.ana);
  assert.deepEqual(shown.map((problem: any) => [problem.bot.id, problem.reason, problem.state, problem.detail]), [
    [token.bot, "needs_token", "down", null], [offline.bot, "offline", "down", "Discord closed the connection"],
  ]);
  // Bo's, not Ana's.
  assert.deepEqual((await problems(cookies.bo)).map((problem: any) => problem.bot.id), [others.bot]);
  assert.deepEqual((await problems(cookies.cy)), []);
  const otherId = (await problems(cookies.bo))[0].id;
  assert.equal((await dismiss(cookies.ana, otherId)).status, 404);
  assert.equal((await dismiss(cookies.ana, "nope")).status, 404);
  // Still down: can't be dismissed.
  const res = await dismiss(cookies.ana, shown[0].id);
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as any).error.code, "still_down");

  // A new token: ready and connected. Until the next round closes it, it isn't shown as down.
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected' where application_id = $1", [token.app]);
  assert.deepEqual((await problems(cookies.ana)).map((problem: any) => problem.bot.id), [offline.bot]);
  await notices.track();
  const after = await problems(cookies.ana);
  assert.deepEqual(after.map((problem: any) => [problem.bot.id, problem.state]), [[token.bot, "back"], [offline.bot, "down"]]);
  assert.equal((await dismiss(cookies.ana, after[0].id)).status, 204);
  assert.deepEqual((await problems(cookies.ana)).map((problem: any) => problem.bot.id), [offline.bot]);

  // One that cleared before they ever saw it isn't shown as back: no nagging.
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected' where application_id = $1", [others.app]);
  await db.query("delete from owner_notices where app = $1", [others.app]);
  await notices.track();
  assert.deepEqual(await problems(cookies.bo), []);
  // Nor after a day.
  await db.query("update discord_apps set status = 'ready', gateway_state = 'connected' where application_id = $1", [offline.app]);
  await notices.track();
  assert.equal((await problems(cookies.ana))[0].state, "back");
  await db.query("update app_incidents set resolved_at = now() - interval '25 hours' where app = $1", [offline.app]);
  assert.deepEqual(await problems(cookies.ana), []);
});
