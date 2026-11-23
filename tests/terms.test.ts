// Agreeing to the Terms of Service and Privacy Policy (src/shared/legal.ts), on a real node (Postgres, Discord and
// camelRun faked): the sign-in page's button (GET /auth/discord?agree=<version>, recorded once the sign-in finishes),
// the web app's dialog (POST /api/me/terms), Allow on the MCP consent page (src/api/oauth.ts), and /api/me's
// termsAgreed and termsChanged (src/api/terms.ts). One terms_agreements row per person and version: the first stays.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { termsChanged } from "../src/api/terms.ts";
import { PRIVACY_URL, TERMS_URL, TERMS_VERSION } from "../src/shared/legal.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const OLD_VERSION = "2026-01-01";
const USERS: Record<string, { id: string; username: string; global_name: string; avatar: null }> = {
  ana: { id: "300000000000000041", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000042", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000043", username: "cy", global_name: "Cy", avatar: null },
  dee: { id: "300000000000000044", username: "dee", global_name: "Dee", avatar: null },
  eve: { id: "300000000000000045", username: "eve", global_name: "Eve", avatar: null },
  fay: { id: "300000000000000046", username: "fay", global_name: "Fay", avatar: null },
  gus: { id: "300000000000000047", username: "gus", global_name: "Gus", avatar: null },
  hal: { id: "300000000000000048", username: "hal", global_name: "Hal", avatar: null },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "terms-node", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  ops: { watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

/** What the browser says of a navigation from a page of the app itself (the sign-in page's button), and from elsewhere. */
const FROM_APP = { "sec-fetch-site": "same-origin" }, FROM_ELSEWHERE = { "sec-fetch-site": "cross-site" };
/** Sign in as `name` from `/auth/discord<query>` (by default, as the app's own button does): the session cookie. */
const signIn = async (name: string, query = "", headers: Record<string, string> = FROM_APP) => {
  const started = await startSignIn(base, `/auth/discord${query}`, headers);
  assert.equal(started.response.status, 302);
  const back = await callback(base, started, `${name}:${started.state}`);
  assert.equal(back.status, 302);
  assert.doesNotMatch(back.headers.get("location")!, /signinError/);
  return sessionOf(back)!;
};
const call = async (cookie: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  return { status: response.status, body: await response.json() };
};
const agreements = async (name: string) =>
  (await db.query("select version, via, agreed_at from terms_agreements where user_id = $1 order by version", [USERS[name].id])).rows as Array<{ version: string; via: string; agreed_at: Date }>;
/**
 * One person's terms_agreed ops event, once it is there. These are written after the answer and never waited for, so
 * an earlier test's can land after a later one's: wait for this person's own, never for a count.
 */
const eventOf = async (user: string) => {
  for (let tries = 0; tries < 250; tries++) {
    const { rows } = await db.query("select subject, detail from ops_events where kind = 'terms_agreed' and subject = $1 order by id", [user]);
    if (rows.length) return rows.at(-1);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`${user}'s terms_agreed event wasn't recorded`);
};

test("the sign-in page's button: signing in with agree=<the current version> records it, via signin", async () => {
  const started = await startSignIn(base, `/auth/discord?next=%2Fnew&agree=${TERMS_VERSION}`, FROM_APP);
  // Kept with the sign-in until Discord sends them back; nothing is recorded before.
  assert.deepEqual((await db.query("select next, terms_version from oauth_states where state = $1", [started.state])).rows, [{ next: "/new", terms_version: TERMS_VERSION }]);
  const back = await callback(base, started, `ana:${started.state}`);
  assert.equal(back.headers.get("location"), "/new");
  const ana = sessionOf(back)!;
  const [row] = await agreements("ana");
  assert.deepEqual({ version: row.version, via: row.via }, { version: TERMS_VERSION, via: "signin" });
  assert.equal((await call(ana, "GET", "/api/me")).body.termsAgreed, true);
  assert.deepEqual(await eventOf(USERS.ana.id), { subject: USERS.ana.id, detail: { version: TERMS_VERSION, via: "signin" } });

  // Signing in from the button again, or in another way: the first agreement stays as it was.
  await signIn("ana", `?agree=${TERMS_VERSION}`);
  await signIn("ana");
  assert.deepEqual(await agreements("ana"), [row]);
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'terms_agreed'")).rows[0].n, 1);
});

test("any other sign-in records nothing: no agree (an install link, /new?prompt=, the MCP page's link), agree from a link elsewhere, an old version, or the Terms changed meanwhile", async () => {
  const bo = await signIn("bo");
  assert.deepEqual(await agreements("bo"), []);
  assert.equal((await call(bo, "GET", "/api/me")).body.termsAgreed, false);

  // The button's own link, opened from another site or an email (or a browser that doesn't say where it came from):
  // nobody saw the line there, so it says nothing. They're asked in the web app.
  for (const headers of [FROM_ELSEWHERE, { "sec-fetch-site": "none" }, {}]) {
    const elsewhere = await fetch(`${base}/auth/discord?agree=${TERMS_VERSION}`, { redirect: "manual", headers });
    const pending = new URL(elsewhere.headers.get("location")!).searchParams.get("state")!;
    assert.equal((await db.query("select terms_version from oauth_states where state = $1", [pending])).rows[0].terms_version, null);
  }
  const linked = await signIn("bo", `?agree=${TERMS_VERSION}`, FROM_ELSEWHERE);
  assert.deepEqual(await agreements("bo"), []);
  assert.equal((await call(linked, "GET", "/api/me")).body.termsAgreed, false);

  // A version that isn't the current one isn't even kept with the sign-in.
  const old = await startSignIn(base, `/auth/discord?agree=${OLD_VERSION}`, FROM_APP);
  assert.equal((await db.query("select terms_version from oauth_states where state = $1", [old.state])).rows[0].terms_version, null);
  await callback(base, old, `cy:${old.state}`);
  assert.deepEqual(await agreements("cy"), []);

  // From the button, but the Terms changed before Discord sent them back (a deploy meanwhile): not these Terms.
  const waiting = await startSignIn(base, `/auth/discord?agree=${TERMS_VERSION}`, FROM_APP);
  await db.query("update oauth_states set terms_version = $2 where state = $1", [waiting.state, OLD_VERSION]);
  await callback(base, waiting, `dee:${waiting.state}`);
  assert.deepEqual(await agreements("dee"), []);

  // /new?prompt= signs in straight away, with no agree.
  const link = await fetch(`${base}/new?prompt=${encodeURIComponent("A dice bot")}`, { redirect: "manual" });
  const linkState = new URL(link.headers.get("location")!).searchParams.get("state")!;
  assert.equal((await db.query("select terms_version from oauth_states where state = $1", [linkState])).rows[0].terms_version, null);
});

test("the dialog: POST /api/me/terms records the current version via dialog, once; another version is a 409", async () => {
  const eve = await signIn("eve");
  // A tab opened before the Terms changed showed other words: it reloads first.
  const stale = await call(eve, "POST", "/api/me/terms", { version: OLD_VERSION });
  assert.deepEqual(stale, { status: 409, body: { error: { code: "terms_changed", message: "The Terms changed. Reload the page to read the new ones." } } });
  assert.deepEqual(await agreements("eve"), []);
  assert.equal((await call(eve, "POST", "/api/me/terms", {})).status, 400);

  const agreed = await call(eve, "POST", "/api/me/terms", { version: TERMS_VERSION });
  assert.equal(agreed.status, 200);
  // The account as /api/me answers it, agreed now.
  assert.deepEqual(agreed.body, (await call(eve, "GET", "/api/me")).body);
  assert.equal(agreed.body.termsAgreed, true);
  const [row] = await agreements("eve");
  assert.deepEqual({ version: row.version, via: row.via }, { version: TERMS_VERSION, via: "dialog" });
  assert.deepEqual(await eventOf(USERS.eve.id), { subject: USERS.eve.id, detail: { version: TERMS_VERSION, via: "dialog" } });

  // Again (two tabs): the same answer, and the first agreement stays.
  const again = await call(eve, "POST", "/api/me/terms", { version: TERMS_VERSION });
  assert.deepEqual(again, agreed);
  assert.deepEqual(await agreements("eve"), [row]);
  // PATCH /api/me answers it too.
  assert.equal((await call(eve, "PATCH", "/api/me", { notifyOffline: false })).body.termsAgreed, true);

  // Someone who agreed on the sign-in page keeps that.
  const ana = await signIn("ana");
  assert.equal((await call(ana, "POST", "/api/me/terms", { version: TERMS_VERSION })).status, 200);
  assert.deepEqual((await agreements("ana")).map(({ via }) => via), ["signin"]);

  // An agreement to older Terms isn't one to these.
  await db.query("insert into terms_agreements (user_id, version, via) values ($1, $2, 'dialog')", [USERS.bo.id, OLD_VERSION]);
  assert.equal((await call(await signIn("bo"), "GET", "/api/me")).body.termsAgreed, false);
  assert.equal((await fetch(`${base}/api/me/terms`, { method: "POST", headers: { "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json" }, body: JSON.stringify({ version: TERMS_VERSION }) })).status, 401);
});

test("termsChanged: someone who agreed to an earlier version only, until they agree now; never someone who never agreed", async () => {
  const terms = (body: { termsAgreed: boolean; termsChanged: boolean }) => ({ termsAgreed: body.termsAgreed, termsChanged: body.termsChanged });
  // Never agreed (a new account): asked, with no word of a change.
  const gus = await signIn("gus");
  assert.equal(await termsChanged(db, USERS.gus.id), false);
  assert.deepEqual(terms((await call(gus, "GET", "/api/me")).body), { termsAgreed: false, termsChanged: false });

  // Agreed to an earlier version only: asked again, told what changed.
  await db.query("insert into terms_agreements (user_id, version, via) values ($1, $2, 'dialog')", [USERS.gus.id, OLD_VERSION]);
  assert.equal(await termsChanged(db, USERS.gus.id), true);
  assert.deepEqual(terms((await call(gus, "GET", "/api/me")).body), { termsAgreed: false, termsChanged: true });
  assert.deepEqual(terms((await call(gus, "PATCH", "/api/me", { notifyTips: true })).body), { termsAgreed: false, termsChanged: true });

  // Agreed now as well: no longer.
  assert.deepEqual(terms((await call(gus, "POST", "/api/me/terms", { version: TERMS_VERSION })).body), { termsAgreed: true, termsChanged: false });
  assert.equal(await termsChanged(db, USERS.gus.id), false);
  assert.deepEqual(terms((await call(gus, "GET", "/api/me")).body), { termsAgreed: true, termsChanged: false });

  // Agreed to the current version only.
  await db.query("insert into users (id, name) values ($1, 'hal')", [USERS.hal.id]);
  await db.query("insert into terms_agreements (user_id, version, via) values ($1, $2, 'discord')", [USERS.hal.id, TERMS_VERSION]);
  assert.equal(await termsChanged(db, USERS.hal.id), false);
});

test("the MCP consent page: the line under Allow only for someone who hasn't agreed, and Allow records it via mcp", async () => {
  const client = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const query = () => new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: "bots", state: randomBytes(8).toString("hex"),
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const page = async (cookie: string, params: URLSearchParams) => await (await fetch(`${base}/oauth/authorize?${params}`, { headers: { cookie } })).text();
  /** The consent form's fields, as a browser sends them. */
  const fields = (html: string) => new URLSearchParams([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) => [name, value.replaceAll("&amp;", "&")]));
  const post = async (cookie: string, form: URLSearchParams, decision: string) => {
    form.set("decision", decision);
    const response = await fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: form });
    assert.equal(response.status, 302);
    return new URL(response.headers.get("location")!);
  };
  const line = /By allowing, you agree to our <a href="([^"]+)"[^>]*>Terms<\/a> and <a href="([^"]+)"[^>]*>Privacy Policy<\/a>\./;

  // Someone who signed in there (the page's own link to /auth/discord?next=, with no agree) and never opened the app.
  const fay = await signIn("fay", `?next=${encodeURIComponent(`/oauth/authorize?${query()}`)}`);
  const html = await page(fay, query());
  const [, terms, privacy] = line.exec(html) ?? [];
  assert.deepEqual([terms, privacy], [TERMS_URL, PRIVACY_URL]);
  assert.match(html, /Allow<\/button>[\s\S]*By allowing, you agree[\s\S]*<\/form>/);
  assert.equal(fields(html).get("terms_version"), TERMS_VERSION);

  // Deny records nothing; neither does Allow from a page that showed other Terms (they changed since).
  assert.equal((await post(fay, fields(html), "deny")).searchParams.get("error"), "access_denied");
  const stale = fields(html);
  stale.set("terms_version", OLD_VERSION);
  assert.ok((await post(fay, stale, "allow")).searchParams.get("code"));
  assert.deepEqual(await agreements("fay"), []);

  // Allow: the code as ever, and their agreement. The line is gone after.
  const back = await post(fay, fields(html), "allow");
  assert.ok(back.searchParams.get("code"));
  assert.equal(back.searchParams.has("terms_version"), false);
  assert.deepEqual((await agreements("fay")).map(({ version, via }) => ({ version, via })), [{ version: TERMS_VERSION, via: "mcp" }]);
  assert.deepEqual(await eventOf(USERS.fay.id), { subject: USERS.fay.id, detail: { version: TERMS_VERSION, via: "mcp" } });
  const later = await page(fay, query());
  assert.match(later, /Connect an application\?[\s\S]*Allow/);
  assert.doesNotMatch(later, /By allowing/);
  assert.equal(fields(later).has("terms_version"), false);

  // Someone who agreed already never sees it.
  const ana = await signIn("ana");
  assert.doesNotMatch(await page(ana, query()), /By allowing/);
});

test("the MCP consent form carries the authorization request and nothing else of its address: a link can't press Allow or agree for them", async () => {
  const client = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const request = new URLSearchParams({
    response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, scope: "bots", state: "s1",
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const dee = await signIn("dee");
  assert.deepEqual(await agreements("dee"), []);

  // A link with a decision, a version and something else of its own in its address.
  const link = new URLSearchParams(request);
  link.append("decision", "allow");
  link.append("terms_version", TERMS_VERSION);
  link.append("terms_version", OLD_VERSION);
  link.append("extra", "x");
  const html = await (await fetch(`${base}/oauth/authorize?${link}`, { headers: { cookie: dee } })).text();
  const hidden = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(([, name, value]) => [name, value]);
  // Each of the request's parameters once, in order, then the version the page showed.
  assert.deepEqual(hidden, [...request, ["terms_version", TERMS_VERSION]]);

  // Deny, as the browser sends the form: denied, and nothing recorded.
  const post = (body: URLSearchParams) => fetch(`${base}/oauth/authorize`, { method: "POST", redirect: "manual", headers: { cookie: dee, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body });
  const deny = new URLSearchParams(hidden);
  deny.append("decision", "deny");
  const denied = await post(deny);
  assert.equal(denied.status, 302);
  assert.equal(new URL(denied.headers.get("location")!).searchParams.get("error"), "access_denied");
  assert.deepEqual(await agreements("dee"), []);

  // A form with two decisions, or two versions, is one someone made: refused, nothing granted or recorded.
  for (const extra of [[["decision", "allow"], ["decision", "deny"]], [["decision", "allow"], ["terms_version", TERMS_VERSION], ["terms_version", TERMS_VERSION]]]) {
    const forged = new URLSearchParams(request);
    for (const [name, value] of extra) forged.append(name, value);
    const refused = await post(forged);
    assert.equal(refused.status, 400);
    assert.equal(refused.headers.get("location"), null);
    assert.match(await refused.text(), /This form was changed/);
  }
  assert.deepEqual(await agreements("dee"), []);
  assert.equal((await db.query("select count(*)::int as n from mcp_tokens where kind = 'code' and data->>'owner' = $1", [USERS.dee.id])).rows[0].n, 0);
});

test("an account's agreements go with it", async () => {
  await db.query("delete from sessions where user_id = $1", [USERS.eve.id]);
  await db.query("delete from users where id = $1", [USERS.eve.id]);
  assert.deepEqual(await agreements("eve"), []);
});
