// The Roblox link page and the website share Discord's sign-in app and callback.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { sealWith } from "../src/api/auth.ts";
import { createNode } from "../src/app/index.ts";
import { V8Exec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, cookieHeader, cookiesOf, sessionOf, startSignIn } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const signin = { clientId: "600000000000000001", clientSecret: "signin-secret" };
const publicUrl = "https://bots.example";
const sessionSecret = "a-session-secret-of-at-least-32-characters";
const people = {
  ana: { id: "300000000000000051", username: "ana" },
  ben: { id: "300000000000000052", username: "ben" },
};

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new V8Exec({ prespawn: 0 });
discord.handler = req => {
  if (req.method === "POST" && req.path === "/oauth2/token") {
    const who = new URLSearchParams(req.body).get("code")?.split(":")[0];
    if (who !== "ana" && who !== "ben") return { status: 400 };
    return { body: { access_token: `token-${who}`, expires_in: 3600 } };
  }
  if (req.method === "GET" && req.path === "/users/@me") {
    if (req.headers.authorization === "Bearer token-ana") return { body: people.ana };
    if (req.headers.authorization === "Bearer token-ben") return { body: people.ben };
    if (req.headers.authorization === "Bot bot-token") return { body: { id: APP, username: "camel", bot: true } };
    return { status: 401 };
  }
  if (req.method === "GET" && req.path === "/users/@me/guilds") return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const exchanges = () => discord.find("POST", "/oauth2/token");
const { pool } = await testDatabase();
const db = pool();
const node = await createNode({
  node: "roblox-link-signin", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", signin, sessionSecret, oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;

test("the Roblox link page asks the website's sign-in app who the person is", async () => {
  const { response, authorize } = await startSignIn(base, "/roblox/link");
  assert.equal(response.status, 302);
  assert.equal(response.url, `${base}/roblox/link`);
  assert.equal(authorize.origin + authorize.pathname, "https://discord.test/oauth2/authorize");
  assert.equal(authorize.searchParams.get("client_id"), signin.clientId);
  assert.equal(authorize.searchParams.get("redirect_uri"), `${publicUrl}/auth/discord/callback`);
  assert.equal(authorize.searchParams.get("scope"), "identify");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  const cookie = response.headers.getSetCookie().find(line => line.startsWith("__Host-camel_rblx_start="));
  assert.ok(cookie);
  assert.match(cookie, /^__Host-camel_rblx_start=[\w-]{43};/);
  const attributes = cookie.split("; ");
  for (const flag of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) assert.ok(attributes.includes(flag), flag);
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
});

test("the Roblox callback identifies the browser without making a website account or session, and leaves sign-in alone", async () => {
  const start = await startSignIn(base, "/roblox/link");
  // The same browser has a main sign-in under way too.
  const signingIn = await startSignIn(base);
  const count = exchanges().length;
  const back = await callback(base, start, `ana:${start.state}`, { cookies: `${start.cookies}; ${signingIn.cookies}` });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/roblox/link");
  assert.ok(!back.headers.getSetCookie().some(line => line.startsWith("__Host-camel_signin_") || line.startsWith("__Host-camel_hold=")), "sign-in's cookies untouched");
  const jar = cookiesOf(back, cookiesOf(start.response));
  assert.ok(jar.get("__Host-camel_rblx"));
  assert.equal(sessionOf(back), undefined);
  assert.equal(exchanges().length, count + 1);
  const form = new URLSearchParams(exchanges()[count].body);
  assert.equal(form.get("client_id"), signin.clientId);
  assert.equal(form.get("client_secret"), signin.clientSecret);
  assert.equal(form.get("redirect_uri"), `${publicUrl}/auth/discord/callback`);
  assert.equal(createHash("sha256").update(form.get("code_verifier")!).digest("base64url"), start.authorize.searchParams.get("code_challenge"), "PKCE pairs");
  assert.equal((await db.query("select id from users where id = $1", [people.ana.id])).rowCount, 0);
  const home = await fetch(`${base}/roblox/link`, { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /You&#39;re @ana on Discord/);
  assert.ok(!discord.requests.some(req => req.path === "/oauth2/token/revoke"));
  // The sign-in under way in that browser still finishes there, as the browser it started in.
  const signedIn = await callback(base, signingIn, `ben:${signingIn.state}`);
  assert.equal(signedIn.status, 302);
  assert.ok(sessionOf(signedIn));
});

test("the Roblox callback asks another browser to start again, and spends its code there", async () => {
  const start = await startSignIn(base, "/roblox/link");
  const count = exchanges().length;
  const back = await callback(base, start, `ana:${start.state}`, { cookies: "" });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/roblox/link/notice?why=again");
  assert.match(await (await fetch(`${base}/roblox/link/notice?why=again`)).text(), /Start again here/);
  assert.ok(!back.headers.getSetCookie().some(line => line.startsWith("__Host-camel_rblx=")));
  assert.equal(sessionOf(back), undefined);
  // Exchanged (with the sign-in app and the step's verifier) and dropped: a copied link to this page is worth nothing.
  assert.equal(exchanges().length, count + 1);
  assert.equal(new URLSearchParams(exchanges()[count]!.body).get("client_id"), signin.clientId);
});

test("main sign-in still signs in the starting browser and holds another browser's callback", async () => {
  const start = await startSignIn(base);
  assert.equal(start.authorize.searchParams.get("client_id"), signin.clientId);
  const back = await callback(base, start, `ben:${start.state}`);
  assert.equal(back.status, 302);
  assert.ok(sessionOf(back));
  assert.equal(new URLSearchParams(exchanges().at(-1)!.body).get("client_id"), signin.clientId);

  const other = await startSignIn(base);
  const held = await callback(base, other, `ben:${other.state}`, { cookies: "" });
  assert.match(await held.text(), /Finish signing in/);
  assert.equal(sessionOf(held), undefined);
});

test("an old Roblox state asks to start over at either callback, and never leaves its code in the address", async () => {
  // A state made before this change (no app named). At the sign-in callback it matters most: someone could send a
  // person Discord's page for the sign-in app with their own sign-in's challenge and this state, then ask for the address.
  const claim = { k: "rblx", e: Date.now() + 60_000, n: "0123456789abcdef" };
  const state = sealWith(sessionSecret, Buffer.from(JSON.stringify(claim)).toString("base64url"));
  const count = exchanges().length;
  for (const path of ["/auth/install/callback", "/auth/discord/callback"]) {
    const back = await fetch(`${base}${path}?code=ana:x&state=${state}`, { redirect: "manual" });
    assert.equal(back.status, 302, path);
    assert.equal(back.headers.get("location"), "/roblox/link/notice?why=expired");
    assert.equal(cookiesOf(back).has("__Host-camel_rblx"), false);
    assert.equal(sessionOf(back), undefined);
  }
  assert.equal(exchanges().length, count);
  assert.match(await (await fetch(`${base}/roblox/link/notice?why=expired`)).text(), /This page expired/);
});
