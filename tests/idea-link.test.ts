// Links to share, on a real node (Postgres, v8-exec) with Discord faked at its HTTP boundary: a new bot from an idea
// (/new?prompt=…&ref=…, through sign-in when signed out, its bot made once), Add to Discord (/add), and the sign-in
// page's source (/?ref=…, which its button passes on as /auth/discord?ref=…).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createNode, type BotsNode } from "../src/app/index.ts";
import { cleanIdea, cleanRef, MAX_IDEA } from "../src/api/ideas.ts";
import { MAX_START_ADD_LENGTH, startLang, startPath } from "../src/shared/create-flow-steps.ts";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { MemoryObjectStore } from "../src/storage/index.ts";
import { LocalTokenVault } from "../src/discord/index.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { FakeApps, FakeRest, ed25519 } from "./discord/fakes.ts";
import { cookieHeader, cookiesOf, sessionOf } from "./signin.ts";
import { tempDir, testDatabase } from "./storage-helpers.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";

const APP = "500000000000000001";
const USERS = {
  ana: { id: "300000000000000001", username: "ana", global_name: "Ana", avatar: null },
  bo: { id: "300000000000000002", username: "bo", global_name: null, avatar: null },
  cy: { id: "300000000000000003", username: "cy", global_name: null, avatar: null, email: "cy@example.com", verified: true },
  dee: { id: "300000000000000004", username: "dee", global_name: null, avatar: null },
  eve: { id: "300000000000000005", username: "eve", global_name: null, avatar: null },
  gus: { id: "300000000000000007", username: "gus", global_name: null, avatar: null, email: "gus@example.com", verified: true },
  ian: { id: "300000000000000009", username: "ian", global_name: null, avatar: null },
  hal: { id: "300000000000000008", username: "hal", global_name: null, avatar: null, email: "hal@example.com", verified: true },
  fay: { id: "300000000000000006", username: "fay", global_name: null, avatar: null },
};

test("an idea from a link is plain text, cut to 2,000 characters; a ref is a short name", () => {
  assert.equal(cleanIdea("  A dice bot\r\nthat rolls\u0000 d20s   "), "A dice bot\nthat rolls d20s");
  assert.equal(cleanIdea("<script>alert(1)</script>"), "<script>alert(1)</script>", "kept as typed: it is text, never HTML");
  assert.equal(cleanIdea("   "), null);
  assert.equal(cleanIdea(null), null);
  const long = cleanIdea("🎲".repeat(MAX_IDEA + 50))!;
  assert.equal([...long].length, MAX_IDEA);
  assert.ok(long.endsWith("🎲"), "never half an emoji");
  assert.equal(cleanRef("Discord-Landing_2.0"), "discord-landing_2.0");
  for (const bad of ["", "a b", "x".repeat(65), "<b>", "a/b", null]) assert.equal(cleanRef(bad), null);
});

test("start languages accept two-letter languages and optional letter or numeric regions", () => {
  for (const [input, tag] of [[" pt-br ", "pt-BR"], ["PT-BR", "pt-BR"], ["ES", "es"], ["es-419", "es-419"]]) {
    assert.equal(startLang(input), tag);
  }
  for (const bad of [null, undefined, "", "  ", "eng", "e", "en_US", "zh-Hant-TW", "es-41", "en-4a1", "fr&add=x"]) {
    assert.equal(startLang(bad), null);
  }
});

test("a link keeps its start screen, add-ons and language as the web app reads them", () => {
  const path = (query: string) => startPath(new URLSearchParams(query));
  const ids = (count: number) => Array.from({ length: count }, (_, i) => `a${i}`).join(",");
  assert.equal(path(""), "/new");
  assert.equal(path("ref=seo&prompt=x&step=name"), "/new");
  assert.equal(path("for=voice"), "/new?for=voice");
  assert.equal(path("for=Moderation&add=Embeds,purge&ref=seo"), "/new?for=moderation&add=embeds,purge");
  assert.equal(path("add=embeds"), "/new?add=embeds");
  assert.equal(path("lang=ja"), "/new?lang=ja");
  assert.equal(path("lang=PT-br&for=voice"), "/new?for=voice&lang=pt-BR");
  assert.equal(path("lang=ES&add=embeds,purge&for=moderation"), "/new?for=moderation&add=embeds,purge&lang=es");
  assert.equal(path("lang=fr&lang=ES-419"), "/new?lang=es-419");
  assert.equal(path("for=voice&lang=es&lang=es_419"), "/new?for=voice");
  // Trimmed; each add-on id on its own: a trailing comma, spaces, empty or ill-formed items drop only themselves.
  assert.equal(path("for=%20moderation%20&add=embeds,purge,"), "/new?for=moderation&add=embeds,purge");
  assert.equal(path("for=moderation&add=embeds,%20purge"), "/new?for=moderation&add=embeds,purge");
  assert.equal(path("for=voice&add=a,,b,%3Cb%3E,a%20b,a"), "/new?for=voice&add=a,b");
  // 20 ids at most; an add longer than the web app's router takes is ignored whole, as there.
  assert.equal(path(`add=${ids(25)}`), `/new?add=${ids(20)}`);
  assert.equal(path(`for=voice&add=embeds,${"x".repeat(MAX_START_ADD_LENGTH)}`), "/new?for=voice");
  // Repeated: the last one, as the web app's router reads it.
  assert.equal(path("for=voice&for=moderation&add=web&add=embeds"), "/new?for=moderation&add=embeds");
  for (const bad of ["a b", "<b>", "a/b", "x".repeat(33), "voice&next=//evil.example", "a,b", ""]) assert.equal(path(`for=${encodeURIComponent(bad)}`), "/new", bad);
});

test("/new?prompt= through sign-in to one new bot, /add, and the sign-in page's source", { skip, timeout: 120_000 }, async () => {
  const discord = await new FakeRest().start();
  const camelRun = await fakeCamelRun();
  const v8 = new LocalWorkerdExec();
  let node: BotsNode | undefined;
  after(async () => {
    await node?.crash().catch(() => {});
    v8.close();
    await Promise.all([discord.stop(), camelRun.close()]);
  });
  const apps = new FakeApps();
  discord.handler = async req => {
    const app = await apps.handle(req);
    if (app) return app;
    if (req.method === "POST" && req.path === "/oauth2/token") {
      const user = new URLSearchParams(req.body).get("code")!.split(":")[0];
      return { body: { access_token: `token-${user}`, refresh_token: `refresh-${user}`, expires_in: 3600 } };
    }
    const user = /^Bearer token-(\w+)$/.exec(String(req.headers.authorization ?? ""))?.[1] as keyof typeof USERS | undefined;
    if (req.path === "/users/@me" && user) return { body: USERS[user] };
    if (req.method === "GET" && /\/commands$/.test(req.path)) return { body: [] };
    return undefined;
  };

  const { pool } = await testDatabase();
  const db = pool();
  const publicUrl = "https://bots.example";
  node = await createNode({
    node: "idea-node", database: pool(), objects: new MemoryObjectStore(), port: 0, internalSecret: "s", pool: v8,
    discord: { token: "bot-token", applicationId: APP, publicKey: ed25519().publicKeyHex, apiBase: discord.url, gateway: false },
    camelRun: { url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch },
    web: { publicUrl, clientSecret: "client-secret", sessionSecret: "a-session-secret-of-at-least-32-characters", oauthBase: "https://discord.test" },
    referrals: { mode: "on", monthlyUsd: 500 },
    apps: { vault: new LocalTokenVault(randomBytes(32)) },
  });
  const base = node.url;

  const open = (path: string, cookie?: string) => fetch(`${base}${path}`, { redirect: "manual", ...(cookie ? { headers: { cookie } } : {}) });
  /**
   * Discord's authorize page (where `start`, a sign-in's start, sent the browser) sends `user` back to the callback, in
   * that browser (every cookie the start set): the session cookie, where it lands, and its ops event (signin_completed,
   * written after the redirect): whether it made the account, and the link it came from.
   */
  let signins = 0;
  const back = async (start: Response, user: keyof typeof USERS) => {
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const callback = await open(`/auth/discord/callback?code=${user}:${state}&state=${state}`, cookieHeader(cookiesOf(start)));
    assert.equal(callback.status, 302);
    signins++;
    let events: Array<{ kind: string; subject: string; detail: unknown }> = [];
    for (let tries = 0; events.length < signins && tries < 250; tries++) {
      if (tries) await new Promise(resolve => setTimeout(resolve, 20));
      events = (await db.query("select kind, subject, detail from ops_events where kind in ('signin_completed', 'signin_failed') order by id")).rows;
    }
    assert.equal(events.length, signins, "one event a sign-in");
    assert.equal(events[signins - 1].kind, "signin_completed");
    assert.equal(events[signins - 1].subject, USERS[user].id);
    // Whether it made the account and its link; where it went is the web app, idea or not (tests/after-signin.test.ts has the rest).
    const { isNew, ref, to } = events[signins - 1].detail as { isNew: boolean; ref: string | null; to: string };
    assert.equal(to, "app");
    return { cookie: sessionOf(callback)!, location: callback.headers.get("location")!, signin: { isNew, ref } };
  };
  const call = async (cookie: string, method: string, path: string, json?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method, redirect: "manual",
      headers: { cookie, ...(method !== "GET" ? { "x-requested-with": "fetch", origin: publicUrl } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const count = async (table: string) => Number((await db.query(`select count(*) as n from ${table}`)).rows[0].n);

  // Add to Discord: the shared app, installed to the person's apps (no server needed). Never cached.
  const add = await open("/add?ref=discord-landing");
  assert.equal(add.status, 302);
  assert.equal(add.headers.get("cache-control"), "no-store");
  const install = new URL(add.headers.get("location")!);
  assert.equal(install.origin + install.pathname, "https://discord.com/oauth2/authorize");
  assert.deepEqual(Object.fromEntries(install.searchParams), { client_id: APP, integration_type: "1", scope: "applications.commands" });

  // Signed out: straight to Discord's sign-in, the idea kept with it, cleaned and cut. Nothing else is made.
  const idea = `Build a <b>trivia</b> bot\u0000 that asks a question every morning. ${"More detail. ".repeat(300)}`;
  const link = await open(`/new?prompt=${encodeURIComponent(idea)}&ref=Discord-Landing`);
  assert.equal(link.status, 302);
  assert.equal(link.headers.get("cache-control"), "no-store");
  const authorize = link.headers.get("location")!;
  assert.ok(authorize.startsWith("https://discord.test/oauth2/authorize?"), authorize);
  assert.equal(await count("bot_ideas"), 0);
  assert.equal(await count("app_bots"), 0);
  const waiting = (await db.query("select idea_prompt, idea_ref from oauth_states")).rows[0];
  assert.equal(waiting.idea_prompt, cleanIdea(idea));
  assert.equal([...waiting.idea_prompt].length, MAX_IDEA);
  assert.equal(waiting.idea_ref, "discord-landing");

  // Back from Discord: signed in, on /new?idea=<id>. Still no bot.
  const { cookie: ana, location, signin } = await back(link, "ana");
  assert.deepEqual(signin, { isNew: true, ref: "discord-landing" });
  const id = /^\/new\?idea=([A-Za-z0-9_-]{32})$/.exec(location)?.[1];
  assert.ok(id, location);
  assert.equal(await count("app_bots"), 0);
  assert.deepEqual((await db.query("select owner, ref from bot_ideas")).rows, [{ owner: USERS.ana.id, ref: "discord-landing" }]);

  // The web app reads it: the idea as plain text. Only its person can.
  assert.deepEqual((await call(ana, "GET", `/api/ideas/${id}`)).body, { prompt: cleanIdea(idea), botId: null });
  const { cookie: bo, signin: boSignin } = await back(await open("/auth/discord"), "bo");
  assert.deepEqual(boSignin, { isNew: true, ref: null });
  assert.equal((await call(bo, "GET", `/api/ideas/${id}`)).status, 404);
  assert.equal((await call(bo, "POST", `/api/ideas/${id}/start`, { name: "quizzy", description: "Trivia" })).status, 404);
  assert.equal((await call("", "GET", `/api/ideas/${id}`)).status, 401);
  // A mutation from elsewhere (no X-Requested-With) is refused.
  assert.equal((await fetch(`${base}/api/ideas/${id}/start`, { method: "POST", headers: { cookie: ana, "content-type": "application/json" }, body: JSON.stringify({ name: "quizzy", description: "Trivia" }) })).status, 403);

  // Started twice at once (a reload, a second tab): one bot. Then again: that bot, not another.
  const input = { name: "quizzy", description: "Trivia every morning", avatarEmoji: "🧠" };
  const both = await Promise.all([call(ana, "POST", `/api/ideas/${id}/start`, input), call(ana, "POST", `/api/ideas/${id}/start`, input)]);
  const made = both.find(result => result.status === 201)!;
  assert.ok(made, JSON.stringify(both.map(result => result.status)));
  assert.equal(made.body.created, true);
  assert.equal(made.body.bot.name, "quizzy");
  assert.equal(made.body.bot.avatarEmoji, "🧠");
  const other = both.find(result => result !== made)!;
  assert.ok(other.status === 409 && other.body.error.code === "idea_starting" || other.status === 200 && other.body.bot.id === made.body.bot.id, JSON.stringify(other));
  const again = await call(ana, "POST", `/api/ideas/${id}/start`, input);
  assert.equal(again.status, 200);
  assert.deepEqual([again.body.bot.id, again.body.created], [made.body.bot.id, false]);
  assert.equal((await call(ana, "GET", "/api/bots")).body.length, 1);
  assert.equal((await call(ana, "GET", `/api/ideas/${id}`)).body.botId, made.body.bot.id);

  // Signed in: the link keeps the idea and goes straight to /new?idea=; its name, taken, is numbered.
  const second = await open(`/new?prompt=${encodeURIComponent("Another trivia bot")}`, ana);
  const secondId = /^\/new\?idea=([A-Za-z0-9_-]{32})$/.exec(second.headers.get("location")!)?.[1];
  assert.ok(secondId);
  assert.equal((await call(ana, "GET", "/api/bots")).body.length, 1, "opening the link makes no bot");
  const numbered = await call(ana, "POST", `/api/ideas/${secondId}/start`, { name: "quizzy", description: "Another trivia bot" });
  assert.equal(numbered.status, 201);
  assert.equal(numbered.body.bot.name, "quizzy-2");

  // Its bot deleted, the idea doesn't make another.
  assert.equal((await call(ana, "DELETE", `/api/bots/${numbered.body.bot.id}`)).status, 204);
  assert.equal((await call(ana, "GET", `/api/ideas/${secondId}`)).body.botId, null);
  const used = await call(ana, "POST", `/api/ideas/${secondId}/start`, { name: "quizzy", description: "Another trivia bot" });
  assert.equal(used.status, 410);
  assert.equal(used.body.error.code, "idea_used");

  // No prompt: the create flow, after signing in when signed out. A source alone keeps nothing.
  assert.equal((await open("/new?ref=discord-landing", ana)).headers.get("location"), "/new");
  assert.equal((await open("/new?prompt=%20%20&ref=x", ana)).headers.get("location"), "/new");
  const ideas = await count("bot_ideas");
  const plain = await open("/new?ref=discord-landing");
  const boAgain = await back(plain, "bo");
  assert.equal(boAgain.location, "/new");
  assert.equal(await count("bot_ideas"), ideas);
  // Bo's second sign-in made no account: recorded with the link it came from all the same.
  assert.deepEqual(boAgain.signin, { isNew: false, ref: "discord-landing" });
  // The source is the account's signup_ref only when the link's sign-in made the account: bo had one already.
  const cy = await back(await open("/new?ref=Sales-Hero"), "cy");
  assert.equal(cy.location, "/new");
  assert.deepEqual(cy.signin, { isNew: true, ref: "sales-hero" });
  const refs = Object.fromEntries((await db.query("select id, signup_ref from users")).rows.map(row => [row.id, row.signup_ref]));
  assert.deepEqual(refs, { [USERS.ana.id]: "discord-landing", [USERS.bo.id]: null, [USERS.cy.id]: "sales-hero" });
  // Cy's verified email is kept for owner notices, never in a sign-in's event.
  assert.equal((await db.query("select email from users where id = $1", [USERS.cy.id])).rows[0].email, "cy@example.com");
  assert.ok(!JSON.stringify((await db.query("select subject, detail from ops_events")).rows).includes("cy@example.com"));
  // Plain /new is the web app's page, not answered here.
  assert.notEqual((await open("/new")).status, 302);
  assert.notEqual((await open("/new?for=voice", ana)).status, 302);
  assert.notEqual((await open("/new?for=voice")).status, 302);
  // A camelai.com page's link (`for`: its start screen, `add`: add-ons to start with) comes back to them after signing
  // in, and keeps them signed in. Ill-formed ones are dropped.
  assert.equal((await open("/new?for=moderation&add=embeds,purge&ref=seo-moderation", ana)).headers.get("location"), "/new?for=moderation&add=embeds,purge");
  assert.equal((await open("/new?for=%3Cb%3E&ref=seo", ana)).headers.get("location"), "/new");
  const landing = await open("/new?for=Voice&ref=seo-voice");
  const landingState = new URL(landing.headers.get("location")!).searchParams.get("state");
  assert.deepEqual((await db.query("select next, idea_prompt, idea_ref from oauth_states where state = $1", [landingState])).rows[0], { next: "/new?for=voice", idea_prompt: null, idea_ref: "seo-voice" });
  const fromLanding = await back(landing, "bo");
  assert.equal(fromLanding.location, "/new?for=voice");
  // With an idea, the idea's bot: the start screen is for the create flow, which an idea skips.
  const withIdea = await back(await open(`/new?prompt=${encodeURIComponent("A voice bot")}&for=voice&ref=seo-voice`), "bo");
  assert.match(withIdea.location, /^\/new\?idea=[A-Za-z0-9_-]{32}$/);

  // The sign-in page, opened from a link with a source (the sales site's LOG IN: `/?ref=nav-login`): its button
  // (web/src/lib/sign-in.ts) passes the source on, and GET /auth/discord keeps it with the sign-in as /new does,
  // cleaned. Only the source: a prompt there is no idea.
  const started = async (query: string) => {
    const start = await open(`/auth/discord${query}`);
    assert.equal(start.status, 302);
    const authorize = start.headers.get("location")!;
    assert.ok(authorize.startsWith("https://discord.test/oauth2/authorize?"), authorize);
    const state = new URL(authorize).searchParams.get("state");
    return { start, waiting: (await db.query("select next, idea_prompt, idea_ref from oauth_states where state = $1", [state])).rows[0] };
  };
  const navLogin = await started(`?ref=Nav-Login&prompt=${encodeURIComponent("A dice bot")}`);
  assert.deepEqual(navLogin.waiting, { next: null, idea_prompt: null, idea_ref: "nav-login" });
  const dee = await back(navLogin.start, "dee");
  assert.equal(dee.location, "/", "home, as any sign-in without an idea");
  assert.deepEqual(dee.signin, { isNew: true, ref: "nav-login" });
  // With the page to come back to.
  const footerLogin = await started(`?next=${encodeURIComponent("/bots/b1?tab=logs")}&ref=footer-login`);
  assert.deepEqual(footerLogin.waiting, { next: "/bots/b1?tab=logs", idea_prompt: null, idea_ref: "footer-login" });
  const eve = await back(footerLogin.start, "eve");
  assert.equal(eve.location, "/bots/b1?tab=logs");
  assert.deepEqual(eve.signin, { isNew: true, ref: "footer-login" });
  // A source cleanRef refuses is dropped: the sign-in is as without one.
  for (const bad of ["", "a%20b", "%3Cb%3E", "a%2Fb", "x".repeat(65), "a%26next%3D%2F%2Fevil.example"]) {
    assert.equal((await started(`?ref=${bad}`)).waiting.idea_ref, null, bad);
  }
  const fay = await back((await started("?ref=a%20b")).start, "fay");
  assert.equal(fay.location, "/");
  assert.deepEqual(fay.signin, { isNew: true, ref: null });
  // An account there already keeps the source it signed up with (the event has this sign-in's).
  const anaAgain = await back((await started("?ref=login-page")).start, "ana");
  assert.deepEqual(anaAgain.signin, { isNew: false, ref: "login-page" });
  // Signed in, the same link is the web app's page: no sign-in starts, nothing is written.
  const states = await count("oauth_states");
  assert.notEqual((await open("/?ref=nav-login", anaAgain.cookie)).status, 302);
  assert.equal(await count("oauth_states"), states);
  const sources = Object.fromEntries((await db.query("select id, signup_ref from users")).rows.map(row => [row.id, row.signup_ref]));
  assert.deepEqual(sources, {
    [USERS.ana.id]: "discord-landing", [USERS.bo.id]: null, [USERS.cy.id]: "sales-hero",
    [USERS.dee.id]: "nav-login", [USERS.eve.id]: "footer-login", [USERS.fay.id]: null,
  });

  // Referral attribution survives both a direct callback and a held sign-in in another browser.
  await db.query("insert into bot_versions(bot,version,script,manifest) values($1,1,'','{}')", [made.body.bot.id]);
  const code = await node.referrals.codeFor(USERS.ana.id);
  assert.ok(code, "Ana's released bot makes her eligible");
  const invited = await started(`?referral=${code.toLowerCase()}`);
  const invitedState = new URL(invited.start.headers.get("location")!).searchParams.get("state");
  assert.deepEqual((await db.query("select referral_code, idea_ref from oauth_states where state=$1", [invitedState])).rows[0],
    { referral_code: code.toLowerCase(), idea_ref: "referral" });
  const gus = await back(invited.start, "gus");
  assert.deepEqual(gus.signin, { isNew: true, ref: "referral" });
  assert.equal((await db.query("select signup_ref from users where id=$1", [USERS.gus.id])).rows[0].signup_ref, "referral");
  assert.equal((await db.query("select referrer from referrals where friend=$1", [USERS.gus.id])).rows[0].referrer, USERS.ana.id);
  // The invite waits for Gus's first message to camel-builder: nothing is granted at sign-up.
  assert.equal((await db.query("select state from referrals where friend=$1", [USERS.gus.id])).rows[0].state, "pending");
  assert.equal((await node.credits.get(USERS.gus.id)).balance, 0);

  const heldStart = await started(`?referral=${code}&ref=custom-source`);
  const state = new URL(heldStart.start.headers.get("location")!).searchParams.get("state");
  const held = await open(`/auth/discord/callback?code=hal:${state}&state=${state}`);
  assert.equal(held.status, 200);
  const holdCookie = held.headers.getSetCookie().find(value => value.startsWith("__Host-camel_hold="))!.split(";")[0];
  const hold = holdCookie.split("=")[1];
  const confirmed = await fetch(`${base}/auth/discord/finish`, { method: "POST", redirect: "manual",
    headers: { cookie: holdCookie, origin: publicUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ hold, decision: "finish" }) });
  assert.equal(confirmed.status, 303);
  assert.equal((await db.query("select signup_ref from users where id=$1", [USERS.hal.id])).rows[0].signup_ref, "custom-source");
  assert.equal((await db.query("select referrer from referrals where friend=$1", [USERS.hal.id])).rows[0].referrer, USERS.ana.id);

  // The account and session survive a referral service failure; sign-in still redirects successfully.
  signins++;
  const claim = node.referrals.claim;
  node.referrals.claim = async () => { throw new Error("referral unavailable"); };
  try {
    const ian = await back((await started(`?referral=${code}`)).start, "ian");
    assert.equal(ian.location, "/");
    assert.ok(ian.cookie);
  } finally { node.referrals.claim = claim; }

});
