// /api/me across a release: a page loaded before Get help (production's web at 8654006) keeps reading the account from
// a node with it. `email` stays what it always was on the wire, an address or null (now the effective one: added and
// confirmed, else Discord's), and where it came from is a field of its own, `emailSource`, which that page's schema
// drops: it is a plain z.object, which strips keys it doesn't know (a strict one would refuse them, and the account
// with them). The web app's tests (web/src/api/me-compat.test.ts) read these answers, and a node from before's, with
// its schema now. A real node on Postgres, with Discord and camelRun faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { CommandType } from "../src/discord/api.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { UpdateMe } from "../src/api/schemas.ts";
import { TIER_LIMITS } from "../src/shared/tiers.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { meSchema as productionMe } from "./fixtures/web-8654006-me.ts";
import { signIn as signInAt } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const USERS: Record<string, { id: string; username: string; global_name: string; avatar: null; email?: string; verified?: boolean }> = {
  ana: { id: "300000000000000031", username: "ana", global_name: "Ana", avatar: null, email: "ana@example.com", verified: true },
  bo: { id: "300000000000000032", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000033", username: "cy", global_name: "Cy", avatar: null, email: "cy@example.com", verified: true },
  dee: { id: "300000000000000034", username: "dee", global_name: "Dee", avatar: null, email: "dee@example.com", verified: false },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
discord.handler = async req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const signedIn = Object.keys(USERS).find(name => req.headers.authorization === `Bearer token-${name}`);
  if (req.path === "/users/@me" && signedIn) return { body: USERS[signedIn] };
  if (req.method === "GET" && req.path === `/applications/${APP}/commands`) return { body: [{ type: CommandType.PRIMARY_ENTRY_POINT, name: "Launch" }] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};

const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "me-compat-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
  apps: { vault: new LocalTokenVault(randomBytes(32)) },
  ops: { watch: false },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});

const signIn = (name: string) => signInAt(node.url, name);
const call = async (name: string, method: string, path: string, json?: unknown) => {
  const response = await fetch(`${node.url}${path}`, {
    method,
    headers: { cookie: cookies[name], ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
    ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
  });
  assert.equal(response.status, 200, `${method} ${path}`);
  return await response.json() as Record<string, unknown>;
};
const cookies: Record<string, string> = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async name => [name, await signIn(name)] as const)));

/** Every /api/me answer a page reads, each kind of email: GET and PATCH. */
const answers = async () => {
  // /api/me never waits on Discord for the shared app's Activities: the node's first read answers soon after it starts.
  for (let tries = 0; tries < 100 && (await call("ana", "GET", "/api/me")).sharedActivity !== true; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  const discord = await call("ana", "GET", "/api/me");
  const none = await call("bo", "GET", "/api/me");
  const unverified = await call("dee", "GET", "/api/me");
  const verified = await call("cy", "GET", "/api/me");
  // As confirming a code leaves it (POST /api/me/email/confirm answers this same Me; tests/contact-email.test.ts).
  await db.query("update users set contact_email = 'cy.added@example.com', contact_email_verified_at = now() where id = $1", [USERS.cy.id]);
  return { discord, none, unverified, verified, added: await call("cy", "GET", "/api/me"), patched: await call("cy", "PATCH", "/api/me", { notifyOffline: false }) };
};
const seen = await answers();

test("preferredLocale accepts only supported app languages and cannot be cleared with null", () => {
  for (const preferredLocale of ["en", "es", "pt-BR", "fr", "de", "ja", "hi"]) assert.equal(UpdateMe.safeParse({ preferredLocale }).success, true);
  for (const preferredLocale of ["en-US", "pt", "zh", null]) assert.equal(UpdateMe.safeParse({ preferredLocale }).success, false);
});

test("on the wire, email is the effective address (a string, or null) and emailSource says where it came from", () => {
  // termsAgreed: none of them signed in with the sign-in page's button; termsChanged: none agreed to an earlier version
  // either (tests/terms.test.ts).
  // communityCard and announcements: none of them has a live bot (tests/community-card.test.ts, tests/announcements.test.ts).
  // notifyTips: "Tips for getting my bots used" (src/ops/first-user-notices.ts), on by default.
  const user = (name: string) => ({ id: USERS[name].id, name: USERS[name].global_name, avatarUrl: null, ops: false, rewards: true, sharedActivity: true, termsAgreed: false, termsChanged: false, communityCard: null, announcements: [], notifyTips: true, notifyReferrals: true, notifyCreditsLow: false, preferredLocale: null, tier: "free", tierLimits: TIER_LIMITS.free, ownApps: { counted: 0, unused: 0, limit: null } });
  assert.deepEqual(seen.discord, { ...user("ana"), email: "ana@example.com", emailSource: "discord", notifyOffline: true });
  assert.deepEqual(seen.none, { ...user("bo"), email: null, emailSource: null, notifyOffline: true });
  // Discord's, but not verified: none.
  assert.deepEqual(seen.unverified, { ...user("dee"), email: null, emailSource: null, notifyOffline: true });
  // Discord's verified one, then one they added, which wins over it.
  assert.deepEqual(seen.verified, { ...user("cy"), email: "cy@example.com", emailSource: "discord", notifyOffline: true });
  assert.deepEqual(seen.added, { ...user("cy"), email: "cy.added@example.com", emailSource: "added", notifyOffline: true });
  assert.deepEqual(seen.patched, { ...user("cy"), email: "cy.added@example.com", emailSource: "added", notifyOffline: false });
});


test("production's page (8654006) reads every answer: email is the address it shows, and newer fields are dropped", () => {
  for (const [kind, body] of Object.entries(seen)) {
    const read = productionMe.safeParse(body);
    assert.ok(read.success, `${kind}: ${read.error?.message}`);
    const { emailSource, termsAgreed, termsChanged, communityCard, announcements, notifyTips, notifyReferrals, notifyCreditsLow, preferredLocale, rewards: _rewards, sharedActivity, tier: _tier, tierLimits: _tierLimits, ownApps: _ownApps, ...before } = body;
    assert.equal(sharedActivity, true, kind);
    assert.equal(notifyTips, true, kind);
    assert.equal(preferredLocale, null, kind);
    assert.ok(emailSource === null || emailSource === "discord" || emailSource === "added", kind);
    assert.equal(typeof termsAgreed, "boolean", kind);
    assert.equal(typeof termsChanged, "boolean", kind);
    assert.equal(communityCard, null, kind);
    assert.deepEqual(announcements, [], kind);
    // Everything that page knows, as the node answered it; nothing it doesn't.
    assert.deepEqual(read.data, before, kind);
    assert.ok(!("emailSource" in read.data) && !("termsAgreed" in read.data) && !("termsChanged" in read.data) && !("communityCard" in read.data) && !("announcements" in read.data) && !("notifyTips" in read.data), kind);
  }
});

test("production's Me schema strips keys it doesn't know: not strict, so a new field can't fail it", () => {
  // A plain z.object: no catchall (strict has never, loose has unknown).
  assert.equal(productionMe.def.catchall, undefined);
  const body = { ...seen.added, notedAt: "2026-10-13T00:00:00Z" };
  assert.deepEqual(productionMe.parse(body), productionMe.parse(seen.added));
  // Were it strict, the new field would fail the whole account ("We couldn't reach camel bots").
  const strict = productionMe.strict().safeParse(seen.added);
  assert.equal(strict.success, false);
  assert.deepEqual(strict.error!.issues.map(issue => issue.code), ["unrecognized_keys"]);
});

test("the shape this branch sent before (email an object) is what failed production's page: it never goes out", () => {
  const read = productionMe.safeParse({ ...seen.added, email: { address: "cy.added@example.com", source: "added" } });
  assert.equal(read.success, false);
  assert.deepEqual(read.error!.issues.map(issue => [issue.path.join("."), issue.code]), [["email", "invalid_type"]]);
  for (const body of Object.values(seen)) assert.ok(body.email === null || typeof body.email === "string");
});

test("baseline: production's own answer (email a string, no emailSource) reads with production's page", () => {
  // As 8654006's node answers GET /api/me: the new node's answer is the same with emailSource, termsAgreed, termsChanged, communityCard, announcements and notifyTips added.
  const production = { id: USERS.ana.id, name: "Ana", avatarUrl: null, email: "ana@example.com", notifyOffline: true, ops: false };
  assert.deepEqual(productionMe.parse(production), production);
  const { emailSource: _, termsAgreed: __, termsChanged: ______, communityCard: ___, announcements: ____, notifyTips: _____, notifyReferrals: _______, notifyCreditsLow: _creditsLow, preferredLocale: _________, rewards: ________, sharedActivity: _sharedActivity, tier: _tier, tierLimits: _tierLimits, ownApps: _ownApps, ...now } = seen.discord;
  assert.deepEqual(now, production);
});
