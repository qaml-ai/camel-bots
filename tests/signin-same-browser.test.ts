// A sign-in with Discord signs in only the browser it started in (src/api/auth.ts): the start sets a cookie for that
// sign-in, and a callback without it signs nobody in. It shows "Finish signing in here?" with whose account it is, and
// only that page's form, from this site and with that browser's cookie, finishes it. So a link to someone else's
// finished sign-in can't sign a browser into their account (login CSRF), on the web app's path and on the ChatGPT app's
// (MCP) consent path. A real node on Postgres, with Discord faked (OAuth and who signed in) and camelRun faked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeRest, ed25519 } from "./discord/fakes.ts";
import { callback, cookiesOf, sessionOf, startSignIn, type Started } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const APP = "500000000000000001";
const publicUrl = "https://bots.example";
const REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1";
const people = {
  ana: { id: "300000000000000051", username: "ana", global_name: "Ana", avatar: "a1b2c3", email: "ana@example.com", verified: true, locale: "en-US", mfa_enabled: true },
  mal: { id: "300000000000000052", username: "mal_lory", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000053", username: "bo", global_name: "Bo", avatar: null },
  cy: { id: "300000000000000054", username: "cy", global_name: "Cy", avatar: null },
  dee: { id: "300000000000000055", username: "dee", global_name: null, avatar: null },
  vic: { id: "300000000000000056", username: "ana.real", global_name: "Ana", avatar: null },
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
  node: "signin-same-browser", database: pool(), dir: tempDir(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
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

/** The `nth` ops event of `kind` about `subject`, once written (they're written after the answer). */
async function eventOf(kind: string, subject: string | null, nth = 1): Promise<Record<string, unknown>> {
  for (let tries = 0; tries < 250; tries++) {
    const { rows } = await db.query("select detail from ops_events where kind = $1 and subject is not distinct from $2 order by id offset $3 limit 1", [kind, subject, nth - 1]);
    if (rows[0]) return rows[0].detail;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`no ${kind} event ${nth} for ${subject}`);
}

const accountOf = async (person: Person) => (await db.query("select id from users where id = $1", [people[person].id])).rowCount;
const me = async (session: string | undefined) => {
  const answer = await fetch(`${base}/api/me`, { headers: session ? { cookie: session } : {} });
  return answer.ok ? ((await answer.json()) as { id: string }).id : answer.status;
};

/** A callback that came back to another browser: its page's words, the hold in its form, and the browser's cookie. */
async function held(answer: Response) {
  assert.equal(answer.status, 200);
  assert.equal(sessionOf(answer), undefined);
  const html = await answer.text();
  const cookie = answer.headers.getSetCookie().find(line => line.startsWith("__Host-camel_hold="))!;
  assert.match(cookie, /^__Host-camel_hold=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=600$/);
  const hold = /name="hold" value="([\w-]+)"/.exec(html)![1]!;
  assert.equal(cookie.split(";")[0], `__Host-camel_hold=${hold}`);
  // Words only: the page's text without its tags.
  const words = html.replace(/<style>[\s\S]*?<\/style>/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  return { html, words, hold, cookie: cookie.split(";")[0]!, headers: answer.headers };
}

/** The held sign-in's form, sent as a browser sends it from the page (Origin this site's), unless `headers` say else. */
const finish = (hold: string, cookie: string | null, decision = "finish", headers: Record<string, string> = { origin: publicUrl }) =>
  fetch(`${base}/auth/discord/finish`, {
    method: "POST", redirect: "manual", body: new URLSearchParams({ hold, decision }),
    headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": SAFARI, ...headers, ...(cookie ? { cookie } : {}) },
  });

test("the start cookie: one per sign-in, not set by any other site, its value tied to the sign-in", async () => {
  const started = await startSignIn(base);
  const line = started.response.headers.getSetCookie().find(cookie => cookie.startsWith("__Host-camel_signin_"))!;
  assert.match(line, /^__Host-camel_signin_[\w-]{16}=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=600$/);
  assert.equal(line.slice("__Host-camel_signin_".length, "__Host-camel_signin_".length + 16), started.state.slice(0, 16));
  // Another sign-in, another cookie: two tabs signing in at once both work.
  const other = await startSignIn(base);
  assert.notEqual(other.cookies, started.cookies);
  // Back in the browser it started in: signed in, the start cookie cleared.
  const back = await callback(base, started, `bo:${started.state}`);
  assert.equal(back.status, 302);
  assert.equal(await me(sessionOf(back)), people.bo.id);
  assert.ok(back.headers.getSetCookie().some(cookie => /^__Host-camel_signin_[\w-]{16}=; Path=\/; .*Max-Age=0$/.test(cookie)));
  assert.equal(sessionOf(await callback(base, other, `bo:${other.state}`)) !== undefined, true);
});

test("a link to someone else's finished sign-in signs nobody in: it asks first, saying whose account it is", async () => {
  // Mal signs in in their own browser and stops before Discord's redirect, keeping its address. Their Discord name is
  // "Ana", like their target's.
  const mals = await startSignIn(base);
  const link = `${base}/auth/discord/callback?code=mal:${mals.state}&state=${mals.state}`;
  // Ana's browser opens it (a link, an image, a redirect): no start cookie of that sign-in.
  const page = await held(await fetch(link, { redirect: "manual", headers: { "user-agent": SAFARI } }));
  assert.match(page.words, / Finish signing in here\? /);
  assert.match(page.words, / Ana @mal_lory on Discord /);
  assert.match(page.words, / Ana @mal_lory on Discord Is @mal_lory your Discord username, and did you just press Authorize on Discord\? If not, close this page\. Someone may be trying to sign you in to their account\. /);
  assert.match(page.words, /Your sign-in started in another app and opened here\. That's why we ask\. Finish signing in Cancel/);
  assert.doesNotMatch(page.words, /signs you out|connect an app/);
  // No account and no session for Mal yet; the page can't be framed, and shows only Discord's pictures.
  assert.equal(await accountOf("mal"), 0);
  assert.equal((await db.query("select count(*)::int as n from sessions where user_id = $1", [people.mal.id])).rows[0].n, 0);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(page.headers.get("content-security-policy")!, /default-src 'none'; .*img-src 'self' https:\/\/cdn\.discordapp\.com; frame-ancestors 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  // The same address again is used up.
  const again = await fetch(link, { redirect: "manual" });
  assert.equal(again.headers.get("location"), "/?signinError=signin_expired");
  assert.equal(sessionOf(again), undefined);
  assert.deepEqual(await eventOf("signin_held", people.mal.id), {
    isNew: true, here: "signed_out", to: "app", started: "link", device: "phone", inApp: null, startDevice: "unknown", startInApp: null,
  });

  // A browser signed in as another Ana: the page tells the two apart by @handle, and she stays signed in.
  const vics = await startSignIn(base);
  const vicSession = sessionOf(await callback(base, vics, `vic:${vics.state}`))!;
  const malsAgain = await startSignIn(base);
  const toVic = await held(await callback(base, malsAgain, `mal:${malsAgain.state}`, { cookies: vicSession }));
  assert.match(toVic.words, / Ana @mal_lory on Discord .* Finishing signs you out of @ana\.real and into @mal_lory\. /);
  assert.equal(await me(vicSession), people.vic.id);

  // Mal's own copy of the page's form can't finish it from another site, or without this browser's cookie.
  const crossSite = await finish(page.hold, page.cookie, "finish", { origin: "https://evil.example" });
  assert.equal(crossSite.status, 303);
  assert.equal(crossSite.headers.get("location"), "/?signinError=csrf");
  assert.equal(sessionOf(crossSite), undefined);
  assert.equal((await finish(page.hold, page.cookie, "finish", { "sec-fetch-site": "cross-site" })).headers.get("location"), "/?signinError=csrf");
  assert.equal((await finish(page.hold, page.cookie, "finish", {})).headers.get("location"), "/?signinError=csrf");
  const noCookie = await finish(page.hold, null);
  assert.equal(noCookie.headers.get("location"), "/?signinError=signin_expired");
  assert.equal(sessionOf(noCookie), undefined);
  assert.equal((await finish(page.hold, "__Host-camel_hold=someone-elses")).headers.get("location"), "/?signinError=signin_expired");
  assert.deepEqual(await eventOf("signin_failed", "csrf"), { stage: "confirm" });
  assert.deepEqual(await eventOf("signin_failed", "signin_expired", 2), { stage: "confirm" });
  // None of those used the hold up: Cancel in that browser drops it, home, signed out.
  const cancelled = await finish(page.hold, page.cookie, "cancel");
  assert.equal(cancelled.status, 303);
  assert.equal(cancelled.headers.get("location"), "/");
  assert.equal(sessionOf(cancelled), undefined);
  assert.ok(cancelled.headers.getSetCookie().some(cookie => /^__Host-camel_hold=; .*Max-Age=0$/.test(cookie)));
  assert.equal((await finish(page.hold, page.cookie)).headers.get("location"), "/?signinError=signin_expired");
  assert.equal(await accountOf("mal"), 0);
});

test("a forged start cookie doesn't count: only the one this site set for that sign-in", async () => {
  const mals = await startSignIn(base);
  const forged = `__Host-camel_signin_${mals.state.slice(0, 16)}=1`;
  await held(await callback(base, mals, `mal:${mals.state}`, { cookies: forged }));
  const another = await startSignIn(base), copied = await startSignIn(base);
  // Another sign-in's cookie, under this one's name.
  const swapped = `__Host-camel_signin_${another.state.slice(0, 16)}=${copied.cookies.split("=")[1]}`;
  await held(await callback(base, another, `mal:${another.state}`, { cookies: swapped }));
});

test("back in another browser for real (a phone handing the sign-in over): Finish signing in signs that browser in", async () => {
  // Started in Discord's in-app browser, finished in Safari, which is signed in as Bo.
  const bo = await startSignIn(base);
  const boSession = sessionOf(await callback(base, bo, `bo:${bo.state}`))!;
  const anas = await startSignIn(base, "/auth/discord?next=%2Fbots%2Fb0123456789abcdef", { "user-agent": SAFARI, "sec-fetch-site": "same-origin" });
  const page = await held(await callback(base, anas, `ana:${anas.state}`, { cookies: boSession, headers: { "user-agent": SAFARI } }));
  assert.match(page.words, / Ana @ana on Discord /);
  assert.match(page.html, /<img src="https:\/\/cdn\.discordapp\.com\/avatars\/300000000000000051\/a1b2c3\.png" alt="">/);
  assert.match(page.words, /Finishing signs you out of @bo and into @ana\./);
  // Still Bo until they finish.
  assert.equal(await me(boSession), people.bo.id);
  assert.deepEqual(await eventOf("signin_held", people.ana.id), {
    isNew: true, here: "other_account", to: "app", started: "page", device: "phone", inApp: null, startDevice: "phone", startInApp: null,
  });

  const finished = await finish(page.hold, `${boSession}; ${page.cookie}`);
  assert.equal(finished.status, 303);
  assert.equal(finished.headers.get("location"), "/bots/b0123456789abcdef");
  assert.equal(await me(sessionOf(finished)), people.ana.id);
  assert.ok(finished.headers.getSetCookie().some(cookie => /^__Host-camel_hold=; .*Max-Age=0$/.test(cookie)));
  assert.deepEqual(await eventOf("signin_completed", people.ana.id), {
    isNew: true, ref: null, to: "app", started: "page", sameBrowser: false, confirmed: true, device: "phone", inApp: null, startDevice: "phone", startInApp: null,
  });
  // Her verified email came through the hold, as it would have directly.
  assert.equal((await db.query("select email from users where id = $1", [people.ana.id])).rows[0].email, "ana@example.com");
  // Used once.
  assert.equal((await finish(page.hold, page.cookie)).headers.get("location"), "/?signinError=signin_expired");
});

test("a browser signed in as the same person already needs no asking; a hold waits 10 minutes at most", async () => {
  const first = await startSignIn(base);
  const session = sessionOf(await callback(base, first, `cy:${first.state}`))!;
  const again = await startSignIn(base);
  const back = await callback(base, again, `cy:${again.state}`, { cookies: session });
  assert.equal(back.status, 302);
  assert.equal(await me(sessionOf(back)), people.cy.id);
  assert.deepEqual(await eventOf("signin_completed", people.cy.id, 2), {
    isNew: false, ref: null, to: "app", started: "link", sameBrowser: false, confirmed: false, device: "unknown", inApp: null, startDevice: "unknown", startInApp: null,
  });

  // Dee has no global name: the page says their @handle. Left 11 minutes, it's gone.
  const dees = await startSignIn(base);
  const page = await held(await callback(base, dees, `dee:${dees.state}`, { cookies: "" }));
  assert.match(page.words, / dee @dee on Discord /);
  assert.match(page.html, /<span class="initials" aria-hidden="true">D<\/span>/);
  await db.query("update signin_holds set created_at = now() - interval '11 minutes'");
  assert.equal((await finish(page.hold, page.cookie)).headers.get("location"), "/?signinError=signin_expired");
  assert.equal(await accountOf("dee"), 0);
});

test("the form needs no X-Requested-With, being a page's own; the API's other POSTs still do", async () => {
  const dees = await startSignIn(base);
  const page = await held(await callback(base, dees, `dee:${dees.state}`, { cookies: "" }));
  // Safari's form with no Origin but Sec-Fetch-Site: same-origin.
  const finished = await finish(page.hold, page.cookie, "finish", { "sec-fetch-site": "same-origin" });
  assert.equal(finished.headers.get("location"), "/");
  assert.equal(await me(sessionOf(finished)), people.dee.id);
  assert.equal((await fetch(`${base}/auth/logout`, { method: "POST", headers: { origin: publicUrl } })).status, 403);
});

test("an idea's link (/new?prompt=) back in another browser: its bot is made once they finish", async () => {
  const started = await startSignIn(base, "/new?prompt=A%20dice%20roller&ref=reddit");
  const page = await held(await callback(base, started, `bo:${started.state}`, { cookies: "" }));
  assert.equal((await db.query("select count(*)::int as n from bot_ideas where owner = $1", [people.bo.id])).rows[0].n, 0);
  const finished = await finish(page.hold, page.cookie);
  assert.match(finished.headers.get("location")!, /^\/new\?idea=[\w-]+$/);
  assert.equal((await db.query("select count(*)::int as n from bot_ideas where owner = $1", [people.bo.id])).rows[0].n, 1);
});

test("the ChatGPT app's consent path: a forged sign-in can't reach its consent page; one back in another browser finishes, then asks", async () => {
  const registered = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
    client_name: "ChatGPT", redirect_uris: [REDIRECT], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "client_secret_post",
  }) })).json();
  const query = new URLSearchParams({
    response_type: "code", client_id: registered.client_id, redirect_uri: REDIRECT, scope: "bots", state: "chatgpt-state",
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"), code_challenge_method: "S256", resource: `${publicUrl}/mcp`,
  });
  const authorize = `/oauth/authorize?${query}`;
  const signInLink = async () => /href="(\/auth\/discord\?[^"]+)"/.exec(await (await fetch(`${base}${authorize}`)).text())![1]!.replaceAll("&amp;", "&");

  // Mal's finished sign-in for the consent page, opened in Cy's browser: held, so the consent page still asks Cy to sign in.
  const mals: Started = await startSignIn(base, await signInLink());
  const forged = await held(await fetch(`${base}/auth/discord/callback?code=mal:${mals.state}&state=${mals.state}`, { redirect: "manual" }));
  assert.match(forged.words, /Next, you'll be asked whether to connect an app, like ChatGPT, to this account\./);
  assert.match(await (await fetch(`${base}${authorize}`)).text(), /<h1>Sign in to camelBots<\/h1>/);
  // Allow from that browser does nothing without a session: back to sign in.
  const allow = await fetch(`${base}/oauth/authorize`, {
    method: "POST", redirect: "manual", headers: { origin: publicUrl, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ ...Object.fromEntries(query), decision: "allow" }),
  });
  assert.equal(allow.status, 303);
  assert.equal(allow.headers.get("location"), authorize);

  // Cy's own sign-in, handed from ChatGPT's browser to another one: Finish signing in, then the consent page, as Cy.
  const cys = await startSignIn(base, await signInLink(), { "sec-fetch-site": "same-origin" });
  const page = await held(await callback(base, cys, `cy:${cys.state}`, { cookies: "" }));
  assert.match(page.words, / Cy @cy on Discord /);
  const finished = await finish(page.hold, page.cookie);
  assert.equal(finished.headers.get("location"), authorize);
  const session = sessionOf(finished)!;
  assert.match(await (await fetch(`${base}${authorize}`, { headers: { cookie: session } })).text(), /Signed in to camelBots as <strong>Cy<\/strong>/);
  const allowed = await fetch(`${base}/oauth/authorize`, {
    method: "POST", redirect: "manual", headers: { cookie: session, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...Object.fromEntries(query), decision: "allow" }),
  });
  const code = new URL(allowed.headers.get("location")!);
  assert.equal(code.origin + code.pathname, REDIRECT);
  assert.equal(code.searchParams.get("state"), "chatgpt-state");
  assert.ok(code.searchParams.get("code"));
  assert.deepEqual(await eventOf("signin_completed", people.cy.id, 3), {
    isNew: false, ref: "chatgpt", to: "mcp", started: "page", sameBrowser: false, confirmed: true, device: "unknown", inApp: null, startDevice: "unknown", startInApp: null,
  });
});

test("without a separate sign-in app the Roblox link page identifies the browser through camelBot", async () => {
  const start = await startSignIn(base, "/roblox/link");
  assert.equal(start.authorize.searchParams.get("client_id"), APP);
  assert.equal(start.authorize.searchParams.get("redirect_uri"), `${publicUrl}/auth/discord/callback`);
  const back = await callback(base, start, `ana:${start.state}`);
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/roblox/link#");
  assert.ok(cookiesOf(back).get("__Host-camel_rblx"));
  assert.equal(sessionOf(back), undefined);
});
