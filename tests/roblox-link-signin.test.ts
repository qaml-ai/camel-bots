// The Roblox link page and the website share Discord's sign-in app and callback.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Auth, sealWith } from "../src/api/auth.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { robloxLinkPages } from "../src/api/roblox-link.ts";
import { createNode } from "../src/app/index.ts";
import { LocalWorkerdExec } from "../src/runtime/index.ts";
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
const v8 = new LocalWorkerdExec();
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
  // Roblox's sign-in on, so its callback runs (never reached: no test here gets that far with Roblox).
  roblox: { oauth: { clientId: "rbx", clientSecret: "rsecret" }, oauthBase: "https://roblox-oauth.invalid/oauth" },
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
  for (const flag of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax", "Max-Age=2100"]) assert.ok(attributes.includes(flag), flag);
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
});

test("the Roblox callback identifies the browser without making a website account or session, and leaves sign-in alone", async () => {
  const start = await startSignIn(base, "/roblox/link");
  // The same browser has a main sign-in under way too.
  const signingIn = await startSignIn(base);
  const count = exchanges().length;
  const back = await callback(base, start, `ana:${start.state}`, { cookies: `${start.cookies}; ${signingIn.cookies}` });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/roblox/link#");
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
  assert.equal(back.headers.get("location"), "/roblox/link/notice?why=again#");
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
    assert.equal(back.headers.get("location"), "/roblox/link/notice?why=expired#");
    assert.equal(cookiesOf(back).has("__Host-camel_rblx"), false);
    assert.equal(sessionOf(back), undefined);
  }
  assert.equal(exchanges().length, count);
  assert.match(await (await fetch(`${base}/roblox/link/notice?why=expired`)).text(), /This page expired/);
});

// Sign-up must not change: the sign-in callback asks the Roblox page first, so anything that isn't a Roblox step's
// state must go on to sign-in, and sign-in must answer exactly as it does without the Roblox page.
const sealedOf = (value: unknown) => sealWith(sessionSecret, Buffer.from(JSON.stringify(value)).toString("base64url"));
const NOT_ROBLOX: Array<[string, string | null]> = [
  ["no state", null], ["an empty state", ""], ["garbage", "x"], ["dots", "..."], ["not base64", "%%%not*base64%%%"],
  // Long, but under what a request line may carry (Node refuses headers over 16 KB before any route sees them).
  ["over-long", "a".repeat(6_000)], ["over-long with a dot", `${"b".repeat(3_000)}.${"c".repeat(3_000)}`],
  ["a sign-in's state", randomBytes(24).toString("base64url")],
  ["a bad seal", `${Buffer.from(JSON.stringify({ k: "rblx", e: Date.now() + 60_000, n: "0123456789abcdef", c: signin.clientId })).toString("base64url")}.forged`],
  ["an own app's authorize state", sealedOf({ k: "authz", b: "b1", e: Date.now() + 60_000 })],
  ["a public link's install state", sealedOf({ k: "use", p: "abc", e: Date.now() + 60_000 })],
  ["an install state", sealedOf({ b: "b1", u: "u1", e: Date.now() + 60_000 })],
  ["a Roblox who cookie", sealedOf({ k: "rbxw", d: people.ana.id, u: "ana", e: Date.now() + 60_000 })],
  ["a Roblox sign-in state", sealedOf({ k: "rbxo", d: people.ana.id, e: Date.now() + 60_000, n: "0123456789abcdef" })],
  ["another case", sealedOf({ k: "RBLX", e: Date.now() + 60_000, n: "0123456789abcdef", c: signin.clientId })],
  ["sealed null", sealedOf(null)], ["a sealed list", sealedOf([{ k: "rblx" }])], ["a sealed string", sealWith(sessionSecret, "rblx")],
];

test("only a Roblox step's sealed state goes to the Roblox page: anything else never throws and goes on to sign-in", async () => {
  const auth = new Auth({ db, publicUrl, clientId: signin.clientId, clientSecret: signin.clientSecret, sessionSecret });
  const pages = robloxLinkPages({
    links: {} as never, roblox: {} as never, publicUrl, seal: value => auth.seal(value), unseal: value => auth.unseal(value),
    discord: { clientId: signin.clientId, clientSecret: signin.clientSecret },
  });
  for (const [what, state] of NOT_ROBLOX) assert.equal(pages.claimOf(state), null, what);
  const count = exchanges().length;
  for (const [what, state] of NOT_ROBLOX) {
    const back = await fetch(`${base}/auth/discord/callback?code=ana:x${state === null ? "" : `&state=${encodeURIComponent(state)}`}`, { redirect: "manual" });
    assert.equal(back.status, 302, what);
    // Sign-in's own answer for a state it doesn't have: home, saying why.
    assert.equal(back.headers.get("location"), `/?signinError=${state ? "signin_expired" : "invalid_callback"}`, what);
  }
  assert.equal(exchanges().length, count, "no code exchanged");
});

test("main sign-in answers the same with the Roblox page wired into its callback and without it", async () => {
  const auth = new Auth({ db, publicUrl, clientId: signin.clientId, clientSecret: signin.clientSecret, sessionSecret, oauthBase: "https://discord.test", apiBase: discord.url });
  const base: ApiConfig = { auth, publicUrl, discord: { clientId: APP, clientSecret: "client-secret" }, bots: {} as ApiConfig["bots"], ideas: {} as ApiConfig["ideas"], directory: {} as ApiConfig["directory"] };
  const robloxLink = robloxLinkPages({
    links: {} as never, roblox: {} as never, publicUrl, seal: value => auth.seal(value), unseal: value => auth.unseal(value),
    discord: { clientId: signin.clientId, clientSecret: signin.clientSecret, apiBase: discord.url, oauthBase: "https://discord.test" },
  });
  const apis = { without: createApi(base), with: createApi({ ...base, robloxLink }) };
  /** What a browser sees of an answer: its status and location, and its cookies' names and settings (values vary). */
  const seen = (response: Response) => ({
    status: response.status,
    location: response.headers.get("location"),
    cookies: response.headers.getSetCookie().map(line => line.replace(/^([^=]+)=([^;]*)/, (_all, name: string, value: string) =>
      `${name.replace(/^__Host-camel_signin_[\w-]{16}$/, "__Host-camel_signin_<state>")}=${value ? "<value>" : ""}`)).sort(),
  });
  const authorizeSeen = (location: string) => {
    const url = new URL(location);
    return { at: url.origin + url.pathname, keys: [...url.searchParams.keys()].sort(), ...Object.fromEntries(["client_id", "redirect_uri", "scope", "response_type", "code_challenge_method"].map(key => [key, url.searchParams.get(key)])) };
  };
  const signIn = async (api: (request: Request) => Promise<Response | null>, sameBrowser: boolean) => {
    const start = (await api(new Request(`${publicUrl}/auth/discord?next=/bots`)))!;
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const jar = cookiesOf(start);
    const back = (await api(new Request(`${publicUrl}/auth/discord/callback?code=${encodeURIComponent(`ben:${state}`)}&state=${state}`,
      { headers: sameBrowser ? { cookie: cookieHeader(jar) } : {} })))!;
    return { start: { ...seen(start), location: authorizeSeen(start.headers.get("location")!) }, back };
  };
  const answers: Record<string, unknown> = {};
  // ben has an account before either runs, so both see the same.
  await signIn(apis.without, true);
  for (const [name, api] of Object.entries(apis)) {
    const same = await signIn(api, true);
    const other = await signIn(api, false);
    const hold = cookiesOf(other.back).get("__Host-camel_hold") ?? "";
    answers[name] = {
      start: same.start, sameBrowser: seen(same.back), session: !!sessionOf(same.back),
      otherBrowser: { ...seen(other.back), page: (await other.back.text()).split(hold).join("<hold>"), session: !!sessionOf(other.back) },
    };
  }
  assert.deepEqual(answers.with, answers.without);
  const shown = answers.with as { sameBrowser: { status: number; location: string }; session: boolean; otherBrowser: { status: number; page: string; session: boolean } };
  assert.deepEqual([shown.sameBrowser.status, shown.sameBrowser.location, shown.session], [302, "/bots", true]);
  assert.equal(shown.otherBrowser.status, 200);
  assert.equal(shown.otherBrowser.session, false);
  assert.match(shown.otherBrowser.page, /Finish signing in/);
});

test("a cookie that won't decode, which any site under the domain could set, doesn't turn a callback into an error page", async () => {
  // An error page at a callback's address would keep its code there for someone to copy.
  const bad = "z=%; other=%E0%A4%A";
  const roblox = await startSignIn(base, "/roblox/link");
  const back = await callback(base, roblox, `ana:${roblox.state}`, { cookies: `${roblox.cookies}; ${bad}` });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get("location"), "/roblox/link#");
  const stranger = await fetch(`${base}/auth/discord/callback?code=ana:x&state=${roblox.state}`, { redirect: "manual", headers: { cookie: bad } });
  assert.equal(stranger.headers.get("location"), "/roblox/link/notice?why=again#");
  const robloxBack = await fetch(`${base}/roblox/link/callback?code=rcode&state=junk`, { redirect: "manual", headers: { cookie: bad } });
  assert.equal(robloxBack.status, 302);
  assert.equal(robloxBack.headers.get("location"), "/roblox/link/notice?why=expired#");
  const signingIn = await startSignIn(base);
  const signedIn = await callback(base, signingIn, `ben:${signingIn.state}`, { cookies: `${signingIn.cookies}; ${bad}` });
  assert.equal(signedIn.status, 302);
  assert.ok(sessionOf(signedIn));
  const junk = await fetch(`${base}/auth/discord/callback?code=ana:x&state=junk`, { redirect: "manual", headers: { cookie: bad } });
  assert.equal(junk.headers.get("location"), "/?signinError=signin_expired");
});
