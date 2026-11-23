// After a sign-up (docs/operations/observability.md, "After a sign-up"): what a sign-in records about where it went,
// where it started and whether it came back to the same browser; how an account was made; the web app's start and
// failures; and the watcher's funnel_drop and the ops connector's after_signin saying where a new account stopped. A real
// node on Postgres, with Discord faked (OAuth and who signed in) and camelRun faked (tests/camelrun.ts). And before an
// account exists: an MCP client's steps through the OAuth server, counted by hour (src/api/oauth-counts.ts).
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { signinTo, type Auth } from "../src/api/auth.ts";
import { createMcp } from "../src/api/mcp.ts";
import { OAuth } from "../src/api/oauth.ts";
import { OAUTH_STEPS, OAuthCounts } from "../src/api/oauth-counts.ts";
import { noteDiscordResponse, resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";
import { browserOf } from "../src/ops/browser.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { SIGNUP_SOURCE_SQL } from "../src/ops/queries.ts";
import { afterSignupOf, stoppedAt } from "../src/ops/after-signin.ts";
import { detect } from "../src/ops/watcher.ts";
import { TERMS_VERSION } from "../src/shared/legal.ts";
import { appPage } from "../src/shared/app-start.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const UA = {
  iphoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
  iphoneInstagram: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 345.0.0.32.97 (iPhone14,5; iOS 17_6; en_US)",
  iphoneWebview: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0.6668.69 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36",
  androidWebview: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.0.0 Mobile Safari/537.36",
  androidTablet: "Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  androidTiktok: "Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/129.0.0.0 Mobile Safari/537.36 musical_ly_2023605030 BytedanceWebview/d8a21c6",
  facebook: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0.0.40.97;FBBV/650000000;FBDV/iPhone14,5]",
  discordDesktop: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9163 Chrome/124.0.6367.243 Electron/30.2.0 Safari/537.36",
  macChrome: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  windowsFirefox: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0",
};

test("a browser's kind: phones, tablets and desktops, and apps' built-in browsers, from the User-Agent alone", () => {
  assert.deepEqual(browserOf(UA.iphoneSafari), { device: "phone", inApp: null });
  assert.deepEqual(browserOf(UA.iphoneChrome), { device: "phone", inApp: null });
  assert.deepEqual(browserOf(UA.iphoneInstagram), { device: "phone", inApp: "instagram" });
  assert.deepEqual(browserOf(UA.iphoneWebview), { device: "phone", inApp: "webview" });
  assert.deepEqual(browserOf(UA.facebook), { device: "phone", inApp: "facebook" });
  assert.deepEqual(browserOf(UA.ipad), { device: "tablet", inApp: null });
  assert.deepEqual(browserOf(UA.androidChrome), { device: "phone", inApp: null });
  assert.deepEqual(browserOf(UA.androidWebview), { device: "phone", inApp: "webview" });
  assert.deepEqual(browserOf(UA.androidTiktok), { device: "phone", inApp: "tiktok" });
  assert.deepEqual(browserOf(UA.androidTablet), { device: "tablet", inApp: null });
  assert.deepEqual(browserOf(UA.discordDesktop), { device: "desktop", inApp: "discord" });
  assert.deepEqual(browserOf(UA.macChrome), { device: "desktop", inApp: null });
  assert.deepEqual(browserOf(UA.windowsFirefox), { device: "desktop", inApp: null });
  assert.deepEqual(browserOf("node"), { device: "unknown", inApp: null });
  assert.deepEqual(browserOf(null), { device: "unknown", inApp: null });
});

test("where a sign-in goes, and the web app's pages, by name", () => {
  assert.equal(signinTo(null), "app");
  assert.equal(signinTo("/new"), "app");
  assert.equal(signinTo("/oauth/authorize?client_id=x&state=y"), "mcp");
  assert.equal(signinTo("/bots/b0123456789abcdef/add?request=r1"), "install");
  assert.equal(signinTo("/bots/b0123456789abcdef/add"), "install");
  assert.equal(signinTo("/bots/b0123456789abcdef"), "app");
  for (const suffix of ["", "?server=100000000000000001", "#page"]) assert.equal(signinTo(`/b/abc123/dashboard${suffix}`), "dashboard");
  for (const next of ["/b/abc123", "/b/abc123/dashboard-other", "/b/abc123/dashboard/extra", "/b/bad-code/dashboard"]) assert.equal(signinTo(next), "app");
  assert.deepEqual(["/", "/new", "/bots/b1", "/bots/b1/add", "/apps/new", "/ops"].map(appPage), ["home", "new", "bot", "other", "other", "other"]);
});

test("dashboard sign-ins that built nothing stay separate from failed builders, even after the app boots", () => {
  for (const app_booted_at of [null, new Date()]) for (const flow_step of [null, "describe"]) {
    const after = afterSignupOf({ source: "direct", signin: { to: "dashboard" }, app_booted_at, flow_step });
    assert.deepEqual(stoppedAt(after), { code: "dashboard", text: "signed in from a bot's dashboard link and has not built anything" });
    assert.equal(stoppedAt({ ...after, built: true }).code, "built");
  }
});

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const people = {
  ana: { id: "300000000000000041", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000042", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000043", username: "cy", global_name: "Cy", avatar: null },
};
type Person = keyof typeof people;

const discord = await new FakeRest().start();
const camelRun = await fakeCamelRun();
const v8 = new LocalWorkerdExec();
// Discord's OAuth: a code names who signs in (`ana:<anything>`), and so does its token.
discord.handler = req => {
  if (req.method === "POST" && req.path === "/oauth2/token") return { body: { access_token: `token-${new URLSearchParams(req.body).get("code")!.split(":")[0]}`, expires_in: 3600 } };
  const who = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as Person | undefined;
  if (req.path === "/users/@me" && who) return { body: people[who] };
  if (req.path === "/users/@me/guilds" && who) return { body: [] };
  if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
  return undefined;
};
const { pool } = await testDatabase();
const db = pool();
const node: BotsNode = await createNode({
  node: "after-signin", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
  discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
  camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
  web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
});
after(async () => {
  await node.crash().catch(() => {});
  v8.close();
  await Promise.all([discord.stop(), camelRun.close()]);
});
const base = node.url;
/** An account's source, as every sign-up count reads it (SIGNUP_SOURCE_SQL). */
const sourceOf = async (id: string) => (await db.query(`select ${SIGNUP_SOURCE_SQL("u")} as source from users u where id = $1`, [id])).rows[0].source;

/** The `nth` ops event of `kind` about `subject`, once written (they're written after the answer). */
async function eventOf(kind: string, subject: string | null, nth = 1): Promise<Record<string, unknown>> {
  for (let tries = 0; tries < 250; tries++) {
    const { rows } = await db.query("select detail from ops_events where kind = $1 and subject is not distinct from $2 order by id offset $3 limit 1", [kind, subject, nth - 1]);
    if (rows[0]) return rows[0].detail;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`no ${kind} event ${nth} for ${subject}`);
}

/**
 * Sign in as `who`: start at `start` (a path of the site) in one browser, and come back to the callback in `back`
 * (the same browser, with the start cookie, or another one without it, where they press Finish signing in). Where it
 * lands, and the session cookie.
 */
async function signIn(who: Person, start: string, browsers: { start: Record<string, string>; back: { ua: string; same: boolean } }) {
  const begun = await fetch(`${base}${start}`, { redirect: "manual", headers: browsers.start });
  assert.equal(begun.status, 302);
  const state = new URL(begun.headers.get("location")!).searchParams.get("state")!;
  const marker = begun.headers.getSetCookie().find(cookie => cookie.startsWith("__Host-camel_signin_"))!;
  assert.match(marker, /^__Host-camel_signin_[\w-]{16}=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  let back = await fetch(`${base}/auth/discord/callback?code=${who}:${state}&state=${state}`, {
    redirect: "manual", headers: { "user-agent": browsers.back.ua, ...(browsers.back.same ? { cookie: marker.split(";")[0] } : {}) },
  });
  // The start cookie, cleared where it came back.
  assert.equal(back.headers.getSetCookie().some(cookie => /^__Host-camel_signin_[\w-]{16}=; .*Max-Age=0$/.test(cookie)), browsers.back.same);
  if (!browsers.back.same) {
    // Another browser: held there until they press Finish signing in (tests/signin-same-browser.test.ts).
    assert.equal(back.status, 200);
    const hold = /name="hold" value="([\w-]+)"/.exec(await back.text())![1]!;
    back = await fetch(`${base}/auth/discord/finish`, {
      method: "POST", redirect: "manual", body: new URLSearchParams({ hold, decision: "finish" }),
      headers: { "user-agent": browsers.back.ua, origin: publicUrl, cookie: back.headers.getSetCookie().find(cookie => cookie.startsWith("__Host-camel_hold="))!.split(";")[0]! },
    });
    assert.equal(back.status, 303);
  } else assert.equal(back.status, 302);
  return { location: back.headers.get("location")!, session: back.headers.getSetCookie().find(cookie => cookie.startsWith("camel_session="))!.split(";")[0] };
}

test("a sign-in records where it went, where it started and whether it came back to that browser; the account, how it was made", async t => {
  // Ana: the sign-in page's button on her phone, back in the same Safari.
  const ana = await signIn("ana", `/auth/discord?agree=${TERMS_VERSION}`, {
    start: { "user-agent": UA.iphoneSafari, "sec-fetch-site": "same-origin" }, back: { ua: UA.iphoneSafari, same: true },
  });
  assert.equal(ana.location, "/");
  assert.deepEqual(await eventOf("signin_completed", people.ana.id), {
    isNew: true, ref: null, to: "app", started: "page", sameBrowser: true, confirmed: false, device: "phone", inApp: null, startDevice: "phone", startInApp: null,
  });
  // Its source is the sign-in's (SIGNUP_SOURCE_SQL): no ref, a Discord @handle.
  assert.equal(await sourceOf(people.ana.id), "direct");

  // Bo: a link in Instagram's browser (no Sec-Fetch-Site, another site's Referer), finished in Safari: another cookie
  // jar, so held there, and finished.
  await signIn("bo", "/auth/discord", {
    start: { "user-agent": UA.iphoneInstagram, referer: "https://www.instagram.com/" }, back: { ua: UA.iphoneSafari, same: false },
  });
  assert.deepEqual(await eventOf("signin_held", people.bo.id), {
    isNew: true, here: "signed_out", to: "app", started: "link", device: "phone", inApp: null, startDevice: "phone", startInApp: "instagram",
  });
  assert.deepEqual(await eventOf("signin_completed", people.bo.id), {
    isNew: true, ref: null, to: "app", started: "link", sameBrowser: false, confirmed: true, device: "phone", inApp: null, startDevice: "phone", startInApp: "instagram",
  });

  // Ana can sign in again even when dead tokens have filled the class. Her account keeps its source.
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  for (let i = 0; i < 1000; i++) noteDiscordResponse(401, null, "GET /users/@me/guilds", "user-tokens");
  await signIn("ana", "/auth/discord?next=%2Fbots%2Fb0123456789abcdef%2Fadd", {
    start: { "user-agent": UA.macChrome, referer: `${publicUrl}/` }, back: { ua: UA.macChrome, same: true },
  });
  assert.deepEqual(await eventOf("signin_completed", people.ana.id, 2), {
    isNew: false, ref: null, to: "install", started: "page", sameBrowser: true, confirmed: false, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null,
  });
  assert.equal(await sourceOf(people.ana.id), "direct");
});

test("an account made for the ChatGPT app: the consent page is its only page; its Allow or Deny is recorded", async () => {
  const registered = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "ChatGPT", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const query = new URLSearchParams({
    response_type: "code", client_id: registered.client_id, redirect_uri: REDIRECT, scope: "bots", state: "s1",
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const authorize = `/oauth/authorize?${query}`;
  // Signed out, the consent page's sign-in link starts it, from the page itself.
  const page = await (await fetch(`${base}${authorize}`)).text();
  const link = /href="(\/auth\/discord\?[^"]*next=[^"]+)"/.exec(page)![1].replaceAll("&amp;", "&");
  const cy = await signIn("cy", link, {
    start: { "user-agent": UA.macChrome, "sec-fetch-site": "same-origin", referer: `${publicUrl}${authorize}` }, back: { ua: UA.macChrome, same: true },
  });
  assert.equal(cy.location, authorize);
  assert.deepEqual(await eventOf("signin_completed", people.cy.id), {
    isNew: true, ref: "chatgpt", to: "mcp", started: "page", sameBrowser: true, confirmed: false, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null,
  });
  // The sign-in page passed the client as its ref (mcpSignupRef): the account's source is ChatGPT.
  assert.equal(await sourceOf(people.cy.id), "chatgpt");
  // The consent page, then Deny: recorded, never the client's name.
  assert.match(await (await fetch(`${base}${authorize}`, { headers: { cookie: cy.session } })).text(), /Connect an application\?/);
  const denied = await fetch(`${base}/oauth/authorize`, {
    method: "POST", redirect: "manual", headers: { cookie: cy.session, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...Object.fromEntries(query), decision: "deny" }),
  });
  assert.equal(new URL(denied.headers.get("location")!).searchParams.get("error"), "access_denied");
  assert.deepEqual(await eventOf("mcp_consent", people.cy.id), { allowed: false, resource: "bots" });
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "x-requested-with": "fetch", origin: publicUrl, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

test("the web app's start (the first kept) and its failures (anyone's, with any secret removed)", async () => {
  const session = (await signIn("ana", "/auth/discord", { start: { "user-agent": UA.macChrome }, back: { ua: UA.macChrome, same: true } })).session;
  await db.query("update users set app_booted_at = null where id = $1", [people.ana.id]);
  assert.equal((await post("/api/me/booted", { page: "new" })).status, 401);
  assert.equal((await post("/api/me/booted", { page: "elsewhere" }, { cookie: session })).status, 400);
  assert.equal((await post("/api/me/booted", { page: "new" }, { cookie: session, "user-agent": UA.androidChrome })).status, 204);
  assert.deepEqual(await eventOf("app_booted", people.ana.id), { page: "new", device: "phone", inApp: null });
  const first = (await db.query("select app_booted_at from users where id = $1", [people.ana.id])).rows[0].app_booted_at;
  assert.ok(first);
  // Again (another browser): nothing changes.
  assert.equal((await post("/api/me/booted", { page: "home" }, { cookie: session, "user-agent": UA.macChrome })).status, 204);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await db.query("select count(*)::int as n from ops_events where kind = 'app_booted' and subject = $1", [people.ana.id])).rows[0].n, 1);
  assert.deepEqual((await db.query("select app_booted_at from users where id = $1", [people.ana.id])).rows[0].app_booted_at, first);

  // The startup screen's report, signed out: nobody's, the browser's kind, the error cut and with its token removed.
  assert.equal((await post("/api/app-error", { stage: "startup", reason: "timeout", page: "home", error: `TypeError: boom at https://bots.example/new?idea=secret-idea Bearer abcdefghijklmnop0123 ${"x".repeat(400)}` }, { "user-agent": UA.iphoneWebview })).status, 204);
  const startup = await eventOf("app_error", null);
  assert.deepEqual({ ...startup, error: undefined }, { stage: "startup", reason: "timeout", page: "home", device: "phone", inApp: "webview", error: undefined });
  assert.match(String(startup.error), /^TypeError: boom at https:\/\/bots\.example\/new\?\[query removed\] Bearer \[removed\] x+…$/);
  assert.ok(String(startup.error).length <= 201);
  // A page's, signed in: theirs.
  assert.equal((await post("/api/app-error", { stage: "render", reason: "error", page: "new" }, { cookie: session, "user-agent": UA.macChrome })).status, 204);
  assert.deepEqual(await eventOf("app_error", people.ana.id), { stage: "render", reason: "error", page: "new", device: "desktop", inApp: null });
  // Not another site's, and only what it may say.
  assert.equal((await post("/api/app-error", { stage: "startup", reason: "timeout", page: "home" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await post("/api/app-error", { stage: "boot", reason: "timeout", page: "home" })).status, 400);
  // One client (its address) sends 10 a minute, then a 429 says when to try again; another client isn't held up.
  const from = (address: string) => post("/api/app-error", { stage: "startup", reason: "asset", page: "home" }, { "x-forwarded-for": address });
  for (let i = 0; i < 10; i++) assert.equal((await from("203.0.113.9")).status, 204);
  const limited = await from("203.0.113.9");
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).error.code, "app_error_limited");
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  assert.equal((await from("203.0.113.10")).status, 204);
});

test("a sign-in that fails clears the start cookie too, and a state that isn't ours names no cookie", async () => {
  const begun = await fetch(`${base}/auth/discord`, { redirect: "manual", headers: { "user-agent": UA.macChrome } });
  const state = new URL(begun.headers.get("location")!).searchParams.get("state")!;
  const marker = begun.headers.getSetCookie().find(cookie => cookie.startsWith("__Host-camel_signin_"))!.split(";")[0]!;
  const cancelled = await fetch(`${base}/auth/discord/callback?error=access_denied&state=${state}`, { redirect: "manual", headers: { cookie: marker } });
  assert.equal(cancelled.headers.get("location"), "/?signinError=signin_cancelled");
  assert.deepEqual(cancelled.headers.getSetCookie(), [`${marker.split("=")[0]}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`]);
  // Anyone can send the callback anything: a state that isn't one of ours clears nothing.
  const forged = await fetch(`${base}/auth/discord/callback?code=x&state=${encodeURIComponent("a=b; Path=/")}`, { redirect: "manual", headers: { cookie: "__Host-camel_signin_a=1" } });
  assert.equal(forged.headers.get("location"), "/?signinError=signin_expired");
  assert.deepEqual(forged.headers.getSetCookie(), []);
});

test("funnel_drop says where a new account stopped, and after_signin counts them", async () => {
  // Accounts made 45 minutes ago that built nothing, each stopped somewhere else.
  // [id, name, how it was made: web (no ref), chatgpt (the sign-in page's ref), dm (DMing camelBot: no handle yet),
  // dm-web (DMing camelBot since its ref says so, then a sign-in on the website), its creating sign-in]. A DM-made
  // account that signed in on the website later has a handle, and no creating sign-in: DmLater, from before DMs set a
  // ref, is told by that alone.
  const accounts: Array<[string, string, "web" | "chatgpt" | "dm" | "dm-web", Record<string, unknown> | null]> = [
    ["400000000000000001", "Never", "web", { to: "app", started: "page", sameBrowser: true, device: "phone", inApp: null, startDevice: "phone", startInApp: null }],
    ["400000000000000002", "Moved", "web", { to: "app", started: "link", sameBrowser: false, device: "phone", inApp: null, startDevice: "phone", startInApp: "discord" }],
    ["400000000000000003", "Booted", "web", { to: "app", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
    ["400000000000000004", "Failed", "web", { to: "app", started: "page", sameBrowser: true, device: "phone", inApp: "webview", startDevice: "phone", startInApp: "webview" }],
    ["400000000000000005", "Left", "chatgpt", { to: "mcp", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
    ["400000000000000006", "Unused", "chatgpt", { to: "mcp", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
    ["400000000000000007", "Dm", "dm", null],
    ["400000000000000008", "Installer", "web", { to: "install", started: "link", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
    ["400000000000000009", "Old", "web", null],
    ["400000000000000010", "DmLater", "web", null],
    ["400000000000000011", "DmOpened", "dm-web", null],
    // Made for ChatGPT, then tried the create flow on the website: still the ChatGPT app's, never a web sign-up's drop.
    ["400000000000000012", "ChatStep", "chatgpt", { to: "mcp", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
    ["400000000000000013", "Dashboard", "web", { to: "dashboard", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null }],
  ];
  for (const [id, name, made, signin] of accounts) {
    const ref = made === "chatgpt" ? "chatgpt" : made === "dm-web" ? "discord-dm" : null;
    await db.query("insert into users (id, name, username, signup_ref, created_at) values ($1, $2, $3, $4, now() - interval '45 minutes')", [id, name, made === "dm" ? null : name.toLowerCase(), ref]);
    if (signin) await db.query("insert into ops_events (kind, subject, detail) values ('signin_completed', $1, $2)", [id, JSON.stringify({ isNew: true, ref, ...signin })]);
  }
  await db.query("update users set app_booted_at = now() - interval '44 minutes' where id = '400000000000000003'");
  await db.query("update users set app_booted_at = now() - interval '44 minutes' where id = '400000000000000013'");
  await db.query(`insert into ops_events (kind, subject, detail) values ('app_booted', '400000000000000003', '{"page":"new","device":"desktop","inApp":null}')`);
  await db.query(`insert into ops_events (kind, subject, detail) values ('app_error', '400000000000000004', '{"stage":"startup","reason":"error","page":"home","device":"phone","inApp":"webview","error":"x is not a function"}')`);
  await db.query(`insert into ops_events (kind, subject, detail) values ('mcp_consent', '400000000000000006', '{"allowed":true,"resource":"bots"}')`);
  await db.query("insert into mcp_grants (id, owner, client_id, client_name, resource) values ('grt_after', '400000000000000006', 'client', 'ChatGPT', 'bots')");
  // Made in DMs, then signed in on the website (not a new account then); one of them opened the web app too.
  await db.query(`insert into ops_events (kind, subject, detail) values ('create_flow_step', '400000000000000012', '{"step":"describe"}')`);
  for (const id of ["400000000000000010", "400000000000000011"]) {
    await db.query("insert into ops_events (kind, subject, detail) values ('signin_completed', $1, $2)", [id, JSON.stringify({ isNew: false, ref: null, to: "app", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null })]);
  }
  await db.query("update users set app_booted_at = now() - interval '40 minutes' where id = '400000000000000011'");
  await db.query(`insert into ops_events (kind, subject, detail) values ('app_booted', '400000000000000011', '{"page":"home","device":"desktop","inApp":null}')`);

  const found = await detect(db);
  const drop = (id: string) => found.find(finding => finding.key === `funnel:${id}`)!;
  const said = (id: string) => drop(id).summary.replace(/^New user \S+ has not built anything 30 min after signing up(?: \(ref [\w-]+\))?; /, "");
  assert.equal(said("400000000000000001"), "the web app never started after sign-in (phone)");
  assert.equal(said("400000000000000002"), "the sign-in came back in another browser than it started in, and the web app never started (phone; started on phone, discord's browser)");
  assert.equal(said("400000000000000003"), "the web app started (desktop) but the create flow never reported a step");
  // Its error's text is the browser's: never in the summary (emailed, and written to GitHub by the triage agent).
  assert.equal(said("400000000000000004"), "the web app didn't start (startup error; phone, an app's built-in browser)");
  assert.equal((drop("400000000000000004").detail as { appError: { error: string } }).appError.error, "x is not a function");
  assert.equal(said("400000000000000005"), "signed in for the ChatGPT app and left its Connect page; never opened the web app");
  assert.equal(said("400000000000000006"), "connected the ChatGPT app and hasn't asked it for anything yet; never opened the web app");
  assert.equal(said("400000000000000007"), "made in camelBot's DMs and never signed in on the website");
  assert.equal(said("400000000000000008"), "signed in from a bot's install link and never opened the web app");
  assert.equal(said("400000000000000009"), "no create-flow step recorded");
  assert.equal(said("400000000000000010"), "made in camelBot's DMs; signed in on the website later, but the web app never started");
  assert.equal(said("400000000000000011"), "made in camelBot's DMs; opened the web app later (desktop)");
  assert.equal(said("400000000000000012"), "signed in for the ChatGPT app and left its Connect page; stopped at the create flow's describe step on the website later");
  assert.equal(said("400000000000000013"), "signed in from a bot's dashboard link and has not built anything");
  assert.equal(drop("400000000000000013").detail?.stopped, "dashboard");
  assert.deepEqual(
    { ...drop("400000000000000003").detail, signedUpAt: undefined },
    {
      user: "400000000000000003", signedUpAt: undefined, ref: null, flowStep: null, source: "direct", webSignin: true,
      signin: { isNew: true, ref: null, to: "app", started: "page", sameBrowser: true, device: "desktop", inApp: null, startDevice: "desktop", startInApp: null },
      appStarted: (drop("400000000000000003").detail as { appStarted: string }).appStarted, appStartedOn: { page: "new", device: "desktop", inApp: null },
      appErrors: 0, appError: null, mcpConsent: null, mcpConnected: false, termsVia: null, stopped: "app_no_step",
    },
  );
  assert.equal(drop("400000000000000006").detail?.mcpConsent, "allowed");

  const tool = opsTools(db, []).find(entry => entry.name === "after_signin")!;
  const answer = await tool.run({ days: 1 }) as { rows: Array<Record<string, unknown>>; stalled: Array<Record<string, unknown>>; signins: Array<Record<string, unknown>> };
  const count = (stopped: string) => answer.rows.filter(row => row.stopped === stopped).reduce((sum, row) => sum + (row.accounts as number), 0);
  // With the earlier tests' real sign-ins, made just now, who built nothing either: Ana (her app started), Bo (back in
  // another browser) and Cy (Deny on the ChatGPT app's page).
  assert.deepEqual(
    Object.fromEntries(["app_never", "other_browser", "app_no_step", "app_failed", "mcp_left", "mcp_denied", "mcp_unused", "discord_dm", "install", "dashboard", "unknown", "built"].map(code => [code, count(code)])),
    { app_never: 1, other_browser: 2, app_no_step: 2, app_failed: 1, mcp_left: 2, mcp_denied: 1, mcp_unused: 1, discord_dm: 3, install: 1, dashboard: 1, unknown: 1, built: 0 },
  );
  const moved = answer.rows.find(row => row.stopped === "other_browser")!;
  assert.deepEqual({ ...moved, accounts: undefined }, { source: "direct", to: "app", started: "link", same_browser: false, device: "phone", in_app: null, stopped: "other_browser", accounts: undefined });
  const stalled = answer.stalled.find(row => row.id === "400000000000000004")!;
  assert.equal(stalled.where, "the web app didn't start (startup error; phone, an app's built-in browser)");
  assert.equal(stalled.appErrors, 1);
  // Every sign-in, new account or not, by the browsers at each end: Bo's came back to another browser, held there and
  // finished. The accounts above, made by hand, count too (one back in another browser before holds, from Discord's).
  const signins = (start: string, inApp: string | null, device: string) =>
    answer.signins.find(row => row.start_device === start && row.start_in_app === inApp && row.device === device && row.in_app === null);
  assert.deepEqual(signins("phone", "instagram", "phone"), { start_device: "phone", start_in_app: "instagram", device: "phone", in_app: null, completed: 1, other_browser: 1, confirmed: 1, held: 1 });
  assert.deepEqual(signins("phone", "discord", "phone"), { start_device: "phone", start_in_app: "discord", device: "phone", in_app: null, completed: 1, other_browser: 1, confirmed: 0, held: 0 });
  assert.equal(signins("desktop", null, "desktop")!.other_browser, 0);
});

test("an MCP client's OAuth steps, counted by hour and client (not the team's operations), logged and written when the hour turns; after_signin's connects", async () => {
  // A clock at 13:20 UTC five days ago: that hour's day is no other test's (the node's own counts are of now).
  const day = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 - 5 * 86_400_000);
  let clock = day.getTime() + 13 * 3600_000 + 20 * 60_000;
  const counts = new OAuthCounts({ db, node: "counts-test", now: () => clock });
  // Password accounts (pw_): the team's in the readouts, so no other test's counts change.
  const team = { id: "pw_counts_team", name: "Team" }, person = { id: "pw_counts_person", name: "Person" };
  await db.query("insert into users (id, name) values ($1, $2), ($3, $4)", [team.id, team.name, person.id, person.name]);
  const sessions: Record<string, { id: string; name: string }> = { team, person };
  const auth = {
    async session(request: Request) {
      const who = /who=(\w+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      return who && sessions[who] ? { id: "session", user: sessions[who] } : null;
    },
    async termsAgreed() { return true; },
    async agreeToTerms() {},
  } as unknown as Auth;
  const oauth = new OAuth({ db, auth, publicUrl, secret: "a-session-secret-of-at-least-32-characters", opsUsers: new Set([team.id]), counts });
  const answer = async (path: string, init: RequestInit = {}) => (await oauth.handle(new Request(`${publicUrl}${path}`, init)))!;
  const CHATGPT = { "user-agent": "openai-mcp/1.0.0" }, CODEX = { "user-agent": "codex-mcp-client/0.40.0" }, BROWSER = { "user-agent": UA.macChrome };
  const register = (body: unknown, headers: Record<string, string> = CHATGPT) =>
    answer("/oauth/register", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

  // Discovery and registration, as ChatGPT's server does them; /ops/mcp's metadata isn't counted.
  assert.equal((await answer("/.well-known/oauth-protected-resource/mcp", { headers: CHATGPT })).status, 200);
  assert.equal((await answer("/.well-known/oauth-authorization-server", { headers: CHATGPT })).status, 200);
  assert.equal((await answer("/.well-known/oauth-protected-resource/ops/mcp", { headers: CHATGPT })).status, 200);
  const chatgpt = await (await register({ client_name: "ChatGPT", redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_post" })).json();
  // The team's connector registering: a registration doesn't say what it is for, so it counts (mcp).
  const claude = await (await register({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "client_secret_post" }, BROWSER)).json();
  assert.equal((await register({ client_name: "Codex", redirect_uris: ["javascript:alert(1)"] }, CODEX)).status, 400);
  assert.equal((await register("not json", CODEX)).status, 400);

  const authorization = (client: { client_id: string; redirect_uris: string[] }, verifier: string, resource = "mcp", drop?: string) => {
    const params = new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: client.redirect_uris[0]!, scope: resource === "mcp" ? "bots" : "ops", state: "s",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/${resource}`,
    });
    if (drop) params.delete(drop);
    return params;
  };
  const authorize = (params: URLSearchParams, who?: string) => answer(`/oauth/authorize?${params}`, { headers: { ...BROWSER, ...(who ? { cookie: `who=${who}` } : {}) } });
  const consent = (params: URLSearchParams, decision: string, who: string, origin = publicUrl) => answer("/oauth/authorize", {
    method: "POST", headers: { ...BROWSER, cookie: `who=${who}`, origin, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...Object.fromEntries(params), decision }),
  });
  const token = (client: { client_id: string; client_secret: string }, body: Record<string, string>) => answer("/oauth/token", {
    method: "POST", headers: { ...CHATGPT, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, ...body }),
  });

  // The authorization page: an unknown client's "Can't connect", an error sent back, signed out, then signed in.
  assert.equal((await authorize(new URLSearchParams({ client_id: "mcp_nope", response_type: "code" }))).status, 400);
  const verifier = randomBytes(32).toString("base64url");
  assert.equal(new URL((await authorize(authorization(chatgpt, verifier, "mcp", "code_challenge"))).headers.get("location")!).searchParams.get("error"), "invalid_request");
  assert.match(await (await authorize(authorization(chatgpt, verifier))).text(), /Sign in with Discord/);
  assert.match(await (await authorize(authorization(chatgpt, verifier), "person")).text(), /Connect an application\?/);
  // Consent: another site's form, Deny, then Allow; the code exchanged once, a second time refused, then a refresh.
  assert.equal((await consent(authorization(chatgpt, verifier), "allow", "person", "https://evil.example")).status, 403);
  assert.equal(new URL((await consent(authorization(chatgpt, verifier), "deny", "person")).headers.get("location")!).searchParams.get("error"), "access_denied");
  const code = new URL((await consent(authorization(chatgpt, verifier), "allow", "person")).headers.get("location")!).searchParams.get("code")!;
  const exchange = { grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: verifier };
  const tokens = await (await token(chatgpt, exchange)).json();
  assert.ok(tokens.access_token);
  assert.equal((await (await token(chatgpt, exchange)).json()).error, "invalid_grant");
  assert.equal((await token(chatgpt, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status, 200);

  // The team's operations connector, all the way through: never counted. Someone off the team refused it is.
  const opsVerifier = randomBytes(32).toString("base64url"), ops = authorization(claude, opsVerifier, "ops/mcp");
  assert.equal((await authorize(ops)).status, 200);
  assert.match(await (await authorize(ops, "team")).text(), /production operations data/);
  const opsCode = new URL((await consent(ops, "allow", "team")).headers.get("location")!).searchParams.get("code")!;
  assert.equal((await token(claude, { grant_type: "authorization_code", code: opsCode, redirect_uri: claude.redirect_uris[0], code_verifier: opsVerifier })).status, 200);
  assert.equal((await authorize(ops, "person")).status, 403);

  // /mcp without a valid token: none from ChatGPT, a wrong one from Codex.
  const mcp = createMcp({ db, oauth, bots: {} as never, builder: {} as never, camelRun: {} as never, publicUrl, installLink: async () => "" });
  const call = (headers: Record<string, string>) => mcp(new Request(`${publicUrl}/mcp`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }));
  assert.equal((await call(CHATGPT)).status, 401);
  assert.equal((await call({ ...CODEX, authorization: "Bearer cbo_not-a-token" })).status, 401);

  const hour = new Date(day.getTime() + 13 * 3600_000).toISOString();
  const expected = {
    "mcp_401 chatgpt missing": 1, "mcp_401 codex invalid": 1,
    "metadata chatgpt resource": 1, "metadata chatgpt server": 1,
    "register chatgpt ok": 1, "register mcp ok": 1, "register codex invalid_redirect_uri": 1, "register codex invalid_client_metadata": 1,
    "authorize unknown error_shown:invalid_client": 1, "authorize chatgpt error_redirected:invalid_request": 1, "authorize chatgpt sign_in": 1,
    "authorize chatgpt consent": 1, "authorize mcp not_team": 1,
    "consent unknown forbidden": 1, "consent chatgpt denied": 1, "consent chatgpt allowed": 1,
    "token chatgpt code_ok": 1, "token chatgpt code:invalid_grant": 1, "token chatgpt refresh_ok": 1,
  };
  const keyed = (entries: Array<{ step: string; client: string; outcome: string; count: number }>) =>
    Object.fromEntries(entries.map(entry => [`${entry.step} ${entry.client} ${entry.outcome}`, entry.count]));
  const events = async (at: string) => (await db.query("select detail, node from ops_events where kind = 'mcp_oauth' and detail->>'hour' = $1", [at])).rows;

  // Nothing is written within the hour; once it turns (the node's minute tick), one line a key and one event.
  await counts.flush();
  assert.deepEqual(await events(hour), []);
  const logged = mock.method(console, "log", () => {});
  try {
    clock += 45 * 60_000;
    await counts.flush();
  } finally { logged.mock.restore(); }
  const lines = logged.mock.calls.flatMap(call => { try { return [JSON.parse(String(call.arguments[0]))]; } catch { return []; } }).filter(line => line.type === "mcp_oauth");
  assert.deepEqual(lines.map(line => Object.keys(line)), lines.map(() => ["type", "hour", "step", "client", "outcome", "count"]));
  assert.deepEqual(keyed(lines.filter(line => line.hour === hour)), expected);
  const [event, ...more] = await events(hour);
  assert.deepEqual([more.length, event?.node, Object.keys(event?.detail ?? {})], [0, "counts-test", ["hour", "counts"]]);
  assert.deepEqual(keyed(event.detail.counts), expected);
  // Within the next hour nothing more is written; once it is over, the next count writes it, as the minute tick would.
  await counts.flush();
  assert.equal((await events(hour)).length, 1);
  assert.equal((await answer("/.well-known/oauth-authorization-server")).status, 200);
  clock += 3600_000;
  assert.equal((await answer("/.well-known/oauth-protected-resource/mcp")).status, 200);
  const next = new Date(day.getTime() + 14 * 3600_000).toISOString();
  for (let tries = 0; tries < 100 && !(await events(next)).length; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  const [written] = await events(next);
  assert.ok(written, "the hour before is written once a count comes in the next");
  assert.deepEqual(keyed(written.detail.counts), { "metadata unknown server": 1 });

  // after_signin's connects: by the UTC day of the hours counted, summed over them, the steps in order.
  const tool = opsTools(db, []).find(entry => entry.name === "after_signin")!;
  const { connects } = await tool.run({ days: 7 }) as { connects: Array<{ day: string; client: string; step: string; outcome: string; count: number }> };
  const ours = connects.filter(row => row.day === hour.slice(0, 10));
  assert.deepEqual(keyed(ours), { ...expected, "metadata unknown server": 1 });
  assert.deepEqual(Object.keys(ours[0]!), ["day", "client", "step", "outcome", "count"]);
  const chatgptSteps = ours.filter(row => row.client === "chatgpt").map(row => OAUTH_STEPS.indexOf(row.step as never));
  assert.deepEqual(chatgptSteps, [...chatgptSteps].sort((a, b) => a - b));
});
