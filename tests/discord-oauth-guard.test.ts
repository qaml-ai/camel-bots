// Discord calls that aren't a bot's (web sign-in and refresh, installs, own apps' authorizations, client-secret checks,
// app lookups, the Roblox link's Discord step, user-token reads and Activity exchanges) go through the invalid-request
// guard (invalid-requests.ts guardedFetch). A flood of refusals holds its class or the person, network, link or bot
// responsible. The node's bots go on. A held call fails as Discord not answering does, and nothing is sent.
import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Auth, SigninError } from "../src/api/auth.ts";
import { clientNetwork } from "../src/api/client-limit.ts";
import { robloxLinkPages } from "../src/api/roblox-link.ts";
import { AppError, checkClientSecret, lookupApplication } from "../src/discord/apps.ts";
import { AuthorizationError, BotAuthorizations, type AuthorizeClaim } from "../src/discord/authorizations.ts";
import { InstallExchangeError, completeInstall, deleteInstallWebhook } from "../src/discord/install.ts";
import {
  CLASS_ACTOR_MAX, CLASS_INVALID_MAX, CLASS_OFFENDER_MIN, GUARDED_CLASSES, NODE_INVALID_SOFT, OFFENDER_MIN, DiscordHeldError, discordRoom, guardedFetch, noteDiscordResponse,
  resetDiscordGuard, takeDiscordResponses, type GuardedClass,
} from "../src/discord/invalid-requests.ts";
import { FakeRest } from "./discord/fakes.ts";

const APP = "500000000000000001";
const GUILD = "100000000000000001";
const fake = await new FakeRest().start();
after(() => fake.stop());
afterEach(() => { resetDiscordGuard(); takeDiscordResponses(); fake.handler = () => undefined; });

/** An address nothing listens on: a request to it fails as Discord not answering does. */
const closed = await new Promise<string>(resolve => {
  const server = createServer().listen(0, "127.0.0.1", () => {
    const { port } = server.address() as AddressInfo;
    server.close(() => resolve(`http://127.0.0.1:${port}/api/v10`));
  });
});

/** A class full: its own cap of refusals in the window. */
const flood = (who: GuardedClass, route = "POST /oauth2/token") => { for (let i = 0; i < CLASS_INVALID_MAX[who]; i++) noteDiscordResponse(401, null, route, who); };
const sent = () => fake.requests.length;
/** The node's bots go on: a bot's request may still go out. */
const botsGoOn = () => assert.doesNotThrow(() => discordRoom("POST /channels/1/messages", "bot-1", false));
const form = (body: unknown) => new URLSearchParams(String(body));
const answer = (status: number, scope?: string) => async () => new Response(null, { status, headers: scope ? { "x-ratelimit-scope": scope } : {} });

test("guardedFetch: no flood, Discord's answer as it came, counted for its class", async () => {
  const response = await guardedFetch({ who: "web-signin", route: "GET /users/@me" }, `${fake.url}/users/@me`, {}, async () => Response.json({ id: "1" }));
  assert.deepEqual(await response.json(), { id: "1" });
  const counted = takeDiscordResponses();
  assert.deepEqual([counted.responses, counted.invalid, counted.held, counted.botHeld], [1, 0, 0, 0]);
});

test("guardedFetch: a burst of 401s on one class holds that class alone, sending nothing", async () => {
  const cap = CLASS_INVALID_MAX.install;
  let calls = 0;
  const refused = async () => { calls++; return new Response(null, { status: 401 }); };
  for (let i = 0; i < cap; i++) await guardedFetch({ who: "install", route: "POST /oauth2/token" }, "http://discord.test/oauth2/token", {}, refused);
  const held = await guardedFetch({ who: "install", route: "POST /oauth2/token" }, "http://discord.test/oauth2/token", {}, refused).catch(error => error);
  assert.ok(held instanceof DiscordHeldError);
  assert.equal(held.scope, "class");
  assert.equal(calls, cap, "held before sending");
  botsGoOn();
  assert.equal((await guardedFetch({ who: "web-signin", route: "POST /oauth2/token" }, "http://discord.test/", {}, answer(200))).status, 200, "another class goes on");
  const counted = takeDiscordResponses();
  assert.deepEqual([counted.unauthorized, counted.botHeld, counted.held, counted.routes["POST /oauth2/token"]], [cap, 1, 0, cap]);
});

test("guardedFetch: one actor's refusals hold that actor alone; a shared 429 isn't theirs", async () => {
  const as = (actor: string) => ({ who: "app-secrets" as const, route: "POST /oauth2/token", actor });
  for (let i = 0; i < 50; i++) await guardedFetch(as("ana"), "http://discord.test/", {}, answer(429, "shared"));
  for (let i = 0; i < CLASS_ACTOR_MAX["app-secrets"] - 1; i++) await guardedFetch(as("ana"), "http://discord.test/", {}, answer(i % 2 ? 401 : 429, "user"));
  await guardedFetch(as("ana"), "http://discord.test/", {}, answer(200));
  await guardedFetch(as("ana"), "http://discord.test/", {}, answer(403));
  const held = await guardedFetch(as("ana"), "http://discord.test/", {}, answer(200)).catch(error => error);
  assert.ok(held instanceof DiscordHeldError);
  assert.equal(held.scope, "class");
  // Someone else, the class and the bots go on.
  assert.equal((await guardedFetch(as("ben"), "http://discord.test/", {}, answer(200))).status, 200);
  botsGoOn();
});

test("guardedFetch: at half the user-token cap, people at the offender threshold are held first", async () => {
  const who = "user-tokens", route = "GET /users/@me/guilds";
  const half = CLASS_INVALID_MAX[who] / 2, offender = CLASS_OFFENDER_MIN[who]!;
  let calls = 0;
  const read = (actor: string, status = 200) => guardedFetch({ who, route, actor }, "http://discord.test/users/@me/guilds", {}, async () => {
    calls++;
    return new Response(null, { status });
  });
  for (let i = 0; i < offender; i++) assert.equal((await read("ana", 401)).status, 401);
  for (let i = 0; i < offender - 1; i++) assert.equal((await read("ben", 401)).status, 401);
  for (let i = calls; i < half - 1; i++) noteDiscordResponse(401, null, route, who);
  assert.equal((await read("ana")).status, 200);

  noteDiscordResponse(401, null, route, who);
  const before = calls;
  await assert.rejects(read("ana"), (error: unknown) => error instanceof DiscordHeldError && error.scope === "class");
  assert.equal(calls, before, "held before sending");
  assert.equal((await read("ben")).status, 200);
  assert.equal((await read("cam")).status, 200);
  assert.equal(calls, before + 2);
});

test("guardedFetch: at half the sign-in cap, an actor below their own cap goes on", async () => {
  const who = "web-signin", route = "POST /oauth2/token";
  const half = CLASS_INVALID_MAX[who] / 2, actorCap = CLASS_ACTOR_MAX[who];
  let calls = 0;
  const exchange = (status: number) => guardedFetch({ who, route, actor: "203.0.113.1" }, "http://discord.test/oauth2/token", { method: "POST" }, async () => {
    calls++;
    return new Response(null, { status });
  });
  for (let i = 0; i < actorCap - 1; i++) assert.equal((await exchange(401)).status, 401);
  for (let i = calls; i < half; i++) noteDiscordResponse(401, null, route, who);
  assert.equal((await exchange(200)).status, 200);
  assert.equal(calls, actorCap);
});

test("guardedFetch: requests waiting on Discord count as refused, so a burst sent at once can't pass the counts", async () => {
  const classCap = CLASS_INVALID_MAX["app-secrets"], actorCap = CLASS_ACTOR_MAX["app-secrets"];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const slow = async () => { calls++; await gate; return new Response(null, { status: 401 }); };
  // One owner's 50 wrong secrets at once, then 50 other owners' at once, all before Discord answers any.
  const burst = Array.from({ length: 100 }, (_, i) => guardedFetch({ who: "app-secrets", route: "POST /oauth2/token", actor: i < 50 ? "ana" : `owner-${i}` }, "http://discord.test/", {}, slow)
    .then(() => "answered", error => error instanceof DiscordHeldError ? "held" : "failed"));
  assert.equal(calls, classCap, "Ana's up to the actor cap, then others' up to the class cap");
  release();
  const outcomes = await Promise.all(burst);
  assert.deepEqual([outcomes.filter(o => o === "answered").length, outcomes.filter(o => o === "held").length], [classCap, 100 - classCap]);
  assert.equal(outcomes.slice(0, 50).filter(o => o === "answered").length, actorCap);
  // Answered 401, they count as refused: the class stays held.
  await assert.rejects(guardedFetch({ who: "app-secrets", route: "POST /oauth2/token", actor: "owner-x" }, "http://discord.test/", {}, answer(200)), DiscordHeldError);
  assert.equal(takeDiscordResponses().unauthorized, classCap);
  botsGoOn();
});

test("every class at its ceiling leaves a busy node under its soft line: bots with refusals of their own go on", async () => {
  // One bot's burst of refused channel creations on the busiest process in 10 minutes in the two weeks to 2026-11-22.
  const busiestNode = 526;
  const classRefusals = GUARDED_CLASSES.reduce((sum, who) => sum + CLASS_INVALID_MAX[who], 0);
  assert.ok(classRefusals + busiestNode + OFFENDER_MIN < NODE_INVALID_SOFT);

  for (let i = 0; i < busiestNode; i++) noteDiscordResponse(403, null, "POST /guilds/:id/channels", "bot-burst");
  for (const who of GUARDED_CLASSES) flood(who);
  // Another bot at the offender threshold still goes on while every class is held.
  for (let i = 0; i < OFFENDER_MIN; i++) noteDiscordResponse(403, null, "POST /channels/:id/messages", "bot-busy");
  assert.doesNotThrow(() => discordRoom("POST /channels/1/messages", "bot-busy", false));
  for (const who of GUARDED_CLASSES) await assert.rejects(guardedFetch({ who, route: "POST /oauth2/token" }, "http://discord.test/", {}, answer(200)), DiscordHeldError, who);
});

test("a client's network: its IPv6 /64, else its address", () => {
  const from = (address: string) => clientNetwork(new Request("https://bots.test/", { headers: { "cf-connecting-ip": address } }));
  assert.equal(from("2001:db8:1:2::1"), from("2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
  assert.equal(from("2001:db8:1:2::1"), "2001:0db8:0001:0002::/64");
  assert.notEqual(from("2001:db8:1:2::1"), from("2001:db8:1:3::1"));
  assert.equal(from("::ffff:203.0.113.9"), "::ffff:203.0.113.9");
  assert.equal(from("203.0.113.9"), "203.0.113.9");
  assert.equal(clientNetwork(new Request("https://bots.test/")), "local");
});

/** Auth over a fake database: one sign-in's state, and sessions' sealed tokens by id. */
function signinAuth(apiBase: string) {
  const sessions = new Map<string, string>();
  const auth = new Auth({
    publicUrl: "https://bots.test", clientId: APP, clientSecret: "signin-secret", sessionSecret: "x".repeat(32), apiBase,
    db: {
      query: async (sql: string, args: unknown[]) => {
        if (sql.startsWith("delete from oauth_states")) return { rows: [{ verifier: "v".repeat(43), next: null, idea_prompt: null, idea_ref: null, journey_visitor_id: null, terms_version: null, start: null, referral_code: null }] };
        if (sql.startsWith("select discord_tokens")) return { rows: [{ discord_tokens: sessions.get(args[0] as string) }] };
        if (sql.startsWith("update sessions set discord_tokens")) { sessions.set(args[0] as string, args[1] as string); return { rows: [] }; }
        throw new Error(`unexpected query: ${sql}`);
      },
    } as never,
  });
  const session = (id: string, refresh: string) => {
    sessions.set(id, (auth as any).encrypt({ access: "expired", refresh, expiresAt: 0, clientId: APP }));
    return { id, user: { id: `user-${id}`, name: id, avatarUrl: null } };
  };
  const finish = (code: string, address?: string) => auth.finish(new URL(`https://bots.test/auth/discord/callback?state=${"s".repeat(32)}&code=${code}`),
    new Request("https://bots.test/auth/discord/callback", { headers: address ? { "cf-connecting-ip": address } : {} }))
    .then((): SigninError => assert.fail("it signed in"), error => error as SigninError);
  return { auth, session, finish };
}

test("web sign-in: an issued token without identify fails at token before reading the user", async () => {
  fake.handler = r => r.path === "/oauth2/token" ? { body: { access_token: "at", scope: "guilds" } } : undefined;
  const before = sent();
  const error = await signinAuth(fake.url).finish("code");
  assert.ok(error instanceof SigninError);
  assert.deepEqual([error.status, error.stage, error.code], [400, "token", "signin_scope"]);
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/oauth2/token"]);
});

test("web sign-in: held, the code exchange fails at `token` as Discord not answering does, and sends nothing", async () => {
  const down = await signinAuth(closed).finish("code");
  flood("web-signin");
  const before = sent();
  const held = await signinAuth(fake.url).finish("code");
  assert.equal(sent(), before);
  assert.ok(held instanceof SigninError && down instanceof SigninError);
  assert.deepEqual([held.status, held.code, held.stage], [down.status, down.code, down.stage]);
  assert.deepEqual([held.status, held.code, held.stage], [500, "signin_failed", "token"]);
  botsGoOn();
});

test("web sign-in: one network's refused exchanges hold its sign-ins alone, and never signed-in people's refreshes", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? form(r.body).get("code") === "dead" ? { status: 429, body: { retry_after: 1 }, headers: { "x-ratelimit-scope": "user" } }
      : form(r.body).get("grant_type") === "refresh_token" ? { body: { access_token: "fresh", refresh_token: "next", expires_in: 3600 } } : { status: 400, body: { error: "invalid_grant" } }
    : undefined;
  const { auth, session, finish } = signinAuth(fake.url);
  for (let i = 0; i < CLASS_ACTOR_MAX["web-signin"]; i++) assert.equal((await finish("dead", "2001:db8:1:2::1")).stage, "token");
  const before = sent();
  // The same /64 from another host: held, unsent.
  assert.equal((await finish("good", "2001:db8:1:2::99")).unexpected?.includes("not sent"), true);
  assert.equal(sent(), before);
  // Another network's sign-in goes on (Discord refuses its code: a 400, which doesn't count).
  assert.equal((await finish("good", "203.0.113.9")).discordStatus, 400);
  assert.equal(sent(), before + 1);
  // A flood of sign-ins at their class's ceiling leaves refreshes alone.
  flood("web-signin");
  assert.equal(await auth.accessToken(session("ana", "good")), "fresh");
  botsGoOn();
});

test("web sign-in: one person's refused refreshes hold their refreshes alone", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? form(r.body).get("refresh_token") === "dead" ? { status: 401, body: { error: "invalid_client" } } : { body: { access_token: "fresh", refresh_token: "next", expires_in: 3600 } }
    : undefined;
  const { auth, session } = signinAuth(fake.url);
  const ana = session("ana", "dead");
  for (let i = 0; i < CLASS_ACTOR_MAX["web-refresh"]; i++) await assert.rejects(auth.accessToken(ana), /Discord refused the sign-in \(401\)/);
  const before = sent();
  await assert.rejects(auth.accessToken(ana), DiscordHeldError);
  assert.equal(sent(), before, "held before sending");
  // Another person's refresh, and the node's bots, go on.
  assert.equal(await auth.accessToken(session("ben", "good")), "fresh");
  botsGoOn();
  assert.equal(form(fake.requests.at(-1)!.body).get("client_secret"), "signin-secret");
});

test("user tokens: one person's refused guild reads hold that person alone", async t => {
  t.mock.method(console, "error", () => {});
  const { auth } = signinAuth(fake.url);
  const path = "/users/@me/guilds", cap = CLASS_ACTOR_MAX["user-tokens"];
  let reply = () => new Response(null, { status: 401 });
  const send = t.mock.method(globalThis, "fetch", async () => reply());
  const read = () => auth.discord("dead", path, { actor: "ana" });
  for (let i = 0; i < cap; i++) await assert.rejects(read, { status: 401, code: "unauthenticated" });
  await assert.rejects(read, { status: 503, code: "discord_unavailable" });
  assert.equal(send.mock.callCount(), cap, "held before sending");
  reply = () => Response.json([]);
  assert.deepEqual(await auth.discord("fresh", path, { actor: "ben" }), []);
  assert.equal(send.mock.callCount(), cap + 1);
  botsGoOn();
});

test("user tokens: sign-in can read an issued token when the class is full", async t => {
  t.mock.method(console, "error", () => {});
  const { auth } = signinAuth(fake.url);
  const profile = { id: "300000000000000001", username: "ana" };
  const send = t.mock.method(globalThis, "fetch", async () => Response.json(profile));
  flood("user-tokens", "GET /users/@me/guilds");
  await assert.rejects(auth.discord("fresh", "/users/@me"), { status: 503, code: "discord_unavailable" });
  assert.equal(send.mock.callCount(), 0);
  flood("web-signin");
  assert.deepEqual(await auth.discord("fresh", "/users/@me", { issued: { who: "web-signin", actor: "203.0.113.1" } }), profile);
  assert.equal(send.mock.callCount(), 1);
  botsGoOn();
});

test("web sign-in: refused issued reads hold the next exchange from their network", async t => {
  t.mock.method(console, "error", () => {});
  const { auth } = signinAuth(fake.url);
  const network = "203.0.113.1", cap = CLASS_ACTOR_MAX["web-signin"];
  let status = 401;
  const send = t.mock.method(globalThis, "fetch", async () => new Response(null, { status }));
  const read = (i: number) => auth.discord(`issued-${i}`, "/users/@me", { issued: { who: "web-signin", actor: network } });
  const exchange = (actor: string) => guardedFetch({ who: "web-signin", route: "POST /oauth2/token", actor }, `${fake.url}/oauth2/token`, { method: "POST" });
  const refused = { status: 401, code: "unauthenticated" };
  for (let i = 0; i < cap; i++) await assert.rejects(read(i), refused);
  await assert.rejects(exchange(network), DiscordHeldError);
  assert.equal(send.mock.callCount(), cap, "the network's exchange was held before sending");

  await assert.rejects(read(cap), refused);
  assert.equal(send.mock.callCount(), cap + 1, "the issued read still went to Discord");
  status = 200;
  assert.equal((await exchange("203.0.113.2")).status, 200);
  assert.equal(send.mock.callCount(), cap + 2);
});

const installOk = (r: { path: string; body: unknown }) => r.path === "/oauth2/token"
  ? form(r.body).get("code") === "dead" ? { status: 401, body: { error: "invalid_client" } } : { body: { access_token: "at", guild: { id: GUILD, name: "Cafe" } } }
  : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
const install = (code: string, guard?: Parameters<typeof completeInstall>[0]["guard"], apiBase = fake.url) =>
  completeInstall({ clientId: APP, clientSecret: "secret", redirectUri: "https://bots.test/r", code, guildId: GUILD, apiBase, ...(guard ? { guard } : {}) });

test("installs: an issued token without identify leaves the installer unknown", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? { body: { access_token: "at", scope: "bot applications.commands", guild: { id: GUILD, name: "Cafe" } } } : undefined;
  const before = sent();
  const completed = await install("good");
  assert.equal(completed.guildId, GUILD);
  assert.equal(completed.installer, null);
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/oauth2/token"]);
});

test("installs: one network's refused exchanges hold its installs alone; public links count apart", async () => {
  fake.handler = installOk;
  for (let i = 0; i < CLASS_ACTOR_MAX.install; i++) await assert.rejects(install("dead", { who: "install", actor: "203.0.113.1" }), InstallExchangeError);
  const before = sent();
  const held = await install("good", { who: "install", actor: "203.0.113.1" }).catch(error => error);
  assert.equal(sent(), before, "held before sending");
  // As Discord not answering is: not an InstallExchangeError, so the callback neither drops a secret nor says Discord refused it.
  const down = await install("good", { who: "install", actor: "203.0.113.3" }, closed).catch(error => error);
  assert.ok(held instanceof DiscordHeldError && !(held instanceof InstallExchangeError) && !(down instanceof InstallExchangeError));
  assert.equal((await install("good", { who: "install", actor: "203.0.113.2" })).installer?.id, "300000000000000001");
  assert.equal((await install("good", { who: "public-install", actor: "203.0.113.1" })).guildId, GUILD);
  botsGoOn();
});

test("installs: once Discord took the code, reading who installed it is never held for the class", async () => {
  // The class fills while the exchange is under way (others' refusals), and the node passes its soft line: the code is
  // spent, so the read still goes.
  fake.handler = r => {
    if (r.path === "/oauth2/token") {
      flood("install");
      for (let i = 0; i < NODE_INVALID_SOFT; i++) noteDiscordResponse(403, null, "POST /channels/:id/messages", `bot-${i % 20}`);
    }
    return installOk(r);
  };
  assert.equal((await install("good", { who: "install", actor: "203.0.113.1" })).installer?.id, "300000000000000001");
  assert.deepEqual(fake.requests.slice(-2).map(r => r.path), ["/oauth2/token", "/users/@me"]);
  // The next install is held before its exchange.
  await assert.rejects(install("good", { who: "install", actor: "203.0.113.1" }), DiscordHeldError);
});

test("installs: a flood through public links holds public installs, never owners' or the bots", async () => {
  fake.handler = installOk;
  flood("public-install");
  const before = sent();
  await assert.rejects(install("good", { who: "public-install", actor: "203.0.113.1" }), DiscordHeldError);
  await assert.rejects(deleteInstallWebhook({ id: "700000000000000001", token: "w" }, { apiBase: fake.url, guard: { who: "public-install" } }), DiscordHeldError);
  assert.equal(sent(), before);
  // Owners' installs (the default class) go on, and their install's /users/@me read with them.
  assert.equal((await install("good")).installer?.name, "ana");
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/oauth2/token", "/users/@me"]);
  botsGoOn();
});

/** BotAuthorizations over a fake database and vault: bots under APP that ask for joinServers. */
function authorizations(apiBase = fake.url) {
  return new BotAuthorizations({
    db: {
      query: async (sql: string) => sql.includes("from discord_bots") ? { rows: [{ app: APP, join: true }] }
        : sql.includes("from bot_authorizations") ? { rows: [{ app: APP, access_token: "old", refresh_token: "refresh", expires_at: new Date(0) }] } : { rows: [] },
    } as never,
    vault: { seal: async (_context: string, value: string) => value, open: async (_context: string, value: string) => value } as never,
    apps: { clientSecret: async () => "secret", hasRedirect: async () => true },
    sign: value => value, redirectUri: "https://bots.test/auth/install/callback", apiBase,
  });
}
const claimFor = (bot: string): AuthorizeClaim => ({ k: "authz", b: bot, a: APP, e: Date.now() + 60_000, n: "n" });

test("bot authorizations: guilds.join without identify fails before reading the user", async () => {
  fake.handler = r => r.path === "/oauth2/token" ? { body: { access_token: "at", scope: "guilds.join" } } : undefined;
  const before = sent();
  await assert.rejects(authorizations().complete(claimFor("bot-a"), "good"),
    (error: unknown) => error instanceof AuthorizationError && error.code === "scope_missing");
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/oauth2/token"]);
});

test("bot authorizations: one bot's refused exchanges hold that bot's alone, failing as Discord not answering does", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? form(r.body).get("code") === "dead" ? { status: 401, body: { error: "invalid_client" } } : { body: { access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "identify guilds.join" } }
    : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
  const store = authorizations();
  // Its app's secret was reset: whoever sends its link's callbacks, from wherever, the refusals are the bot's.
  for (let i = 0; i < CLASS_ACTOR_MAX["bot-authorizations"]; i++) await assert.rejects(store.complete(claimFor("bot-a"), "dead", `203.0.113.${i}`), (error: AuthorizationError) => error.code === "invalid_client");
  const before = sent();
  const held = await store.complete(claimFor("bot-a"), "good", "198.51.100.1").catch(error => error);
  assert.equal(sent(), before, "held before sending");
  const down = await authorizations(closed).complete(claimFor("bot-c"), "good").catch(error => error);
  assert.ok(held instanceof AuthorizationError && down instanceof AuthorizationError);
  assert.deepEqual([held.code, held.message], [down.code, down.message]);
  assert.equal(held.code, "discord");
  // Another bot's go on.
  assert.equal((await store.complete(claimFor("bot-b"), "good")).user.id, "300000000000000001");
  botsGoOn();
});

test("bot authorizations: strangers sending a bot's link's callbacks hold their own network, never the bot", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? form(r.body).get("code") === "junk" ? { status: 400, body: { error: "invalid_grant" }, delayMs: 300 } : { body: { access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "identify guilds.join" } }
    : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
  const store = authorizations();
  // One network sends its allowance in junk codes at once, all waiting on Discord.
  const junk = Array.from({ length: CLASS_ACTOR_MAX["bot-authorizations"] }, () => store.complete(claimFor("bot-a"), "junk", "203.0.113.5").catch(error => error));
  await new Promise(resolve => setTimeout(resolve, 100));
  const before = sent();
  // That network's next is held unsent; someone else's on the same bot goes on.
  await assert.rejects(store.complete(claimFor("bot-a"), "good", "203.0.113.5"), (error: AuthorizationError) => error.code === "discord");
  assert.equal(sent(), before);
  assert.equal((await store.complete(claimFor("bot-a"), "good", "198.51.100.7")).user.id, "300000000000000001");
  assert.ok((await Promise.all(junk)).every(error => error instanceof AuthorizationError && error.code === "invalid_grant"));
  // A flood's 429s are nobody's secret: they hold the networks that sent them, never the bot.
  fake.handler = r => r.path === "/oauth2/token" ? { status: 429, body: { retry_after: 1 }, headers: { "x-ratelimit-scope": "user" } } : undefined;
  for (let i = 0; i < CLASS_ACTOR_MAX["bot-authorizations"]; i++) await assert.rejects(store.complete(claimFor("bot-a"), "good", `192.0.2.${i}`), (error: AuthorizationError) => error.code === "status_429");
  fake.handler = r => r.path === "/oauth2/token" ? { body: { access_token: "at", scope: "identify guilds.join" } } : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
  assert.equal((await store.complete(claimFor("bot-a"), "good", "198.51.100.8")).user.id, "300000000000000001");
  botsGoOn();
});

test("bot authorizations: the sweep's refused revokes count apart, and never hold bots' authorizations", async () => {
  fake.handler = r => r.path === "/oauth2/token/revoke" ? { status: 401, body: { error: "invalid_client" } }
    : r.path === "/oauth2/token" ? { body: { access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "identify guilds.join" } }
    : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
  const classCap = CLASS_INVALID_MAX["authorization-revokes"], actorCap = CLASS_ACTOR_MAX["authorization-revokes"];
  // Each bot has its actor allowance in stale authorizations, enough to fill the class with another bot's worth left.
  const stale = Array.from({ length: classCap + actorCap }, (_, i) => ({ bot: `bot-${Math.floor(i / actorCap)}`, user: `30000000000000${String(i).padStart(4, "0")}`, app: APP, access_token: "old" }));
  let forgotten = 0;
  const sweeping = new BotAuthorizations({
    db: { query: async (sql: string) => sql.startsWith("delete from bot_authorizations a") ? { rows: [], rowCount: 0 }
      : sql.includes("where used_at <") ? { rows: stale } : sql.startsWith("delete from bot_authorizations where") ? (forgotten++, { rows: [] }) : { rows: [] } } as never,
    vault: { seal: async (_context: string, value: string) => value, open: async (_context: string, value: string) => value } as never,
    apps: { clientSecret: async () => "secret", hasRedirect: async () => true },
    sign: value => value, redirectUri: "https://bots.test/auth/install/callback", apiBase: fake.url,
  });
  const before = sent();
  assert.equal(await sweeping.sweep(), stale.length);
  assert.equal(forgotten, stale.length, "every stale one goes, revoked or not");
  assert.equal(sent() - before, classCap, "revokes stop at the class cap");
  // Bots' authorizations go on.
  assert.equal((await authorizations().complete(claimFor("bot-a"), "good")).user.id, "300000000000000001");
  botsGoOn();
});

test("bot authorizations: held, a refresh fails as Discord not answering does and keeps the authorization", async () => {
  flood("bot-authorizations");
  const before = sent();
  await assert.rejects(authorizations().accessToken("bot-a", APP, "300000000000000001"), (error: AuthorizationError) => error.code === "discord");
  assert.equal(sent(), before);
  botsGoOn();
});

test("client-secret checks: one owner retrying wrong secrets is held alone, as Discord not answering is", async () => {
  fake.handler = r => r.path === "/oauth2/token"
    ? String(r.headers.authorization) === `Basic ${Buffer.from(`${APP}:${"g".repeat(32)}`).toString("base64")}` ? { body: { access_token: "x" } } : { status: 401, body: { error: "invalid_client" } }
    : undefined;
  for (let i = 0; i < CLASS_ACTOR_MAX["app-secrets"]; i++) await assert.rejects(checkClientSecret(APP, "w".repeat(32), fake.url, "owner-1"), (error: AppError) => error.code === "invalid_secret");
  const before = sent();
  const held = await checkClientSecret(APP, "g".repeat(32), fake.url, "owner-1").catch(error => error);
  const down = await checkClientSecret(APP, "g".repeat(32), closed, "owner-3").catch(error => error);
  assert.equal(sent(), before);
  assert.ok(held instanceof AppError && down instanceof AppError);
  assert.deepEqual([held.code, held.status, held.message], [down.code, down.status, down.message]);
  await checkClientSecret(APP, "g".repeat(32), fake.url, "owner-2");
  botsGoOn();
});

test("app lookups: held, an app's lookup is `unsure` (as Discord not answering is) and sends nothing", async () => {
  fake.handler = r => r.path === `/applications/${APP}/rpc` ? { body: { id: APP } } : undefined;
  assert.equal(await lookupApplication(APP, fake.url), "exists");
  assert.equal(await lookupApplication(APP, closed), "unsure");
  flood("app-lookups", "GET /applications/:id/rpc");
  const before = sent();
  assert.equal(await lookupApplication(APP, fake.url), "unsure");
  assert.equal(sent(), before);
  botsGoOn();
});

/** Discord's step started and back in the same browser, with a code: where the callback sends it. */
async function robloxDiscordBack(apiBase: string) {
  const { auth } = signinAuth(apiBase);
  const linking = robloxLinkPages({
    links: {} as never, roblox: {} as never, publicUrl: "https://bots.test", seal: value => auth.seal(value), unseal: value => auth.unseal(value),
    discord: { clientId: APP, clientSecret: "signin-secret", apiBase, oauthBase: "https://discord.test" },
  });
  const start = (await linking.handle(new Request("https://bots.test/roblox/link")))!;
  const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
  const cookie = start.headers.getSetCookie().map(line => line.split(";")[0]).join("; ");
  const url = new URL(`https://bots.test/auth/discord/callback?code=c&state=${encodeURIComponent(state)}`);
  return (await linking.discordBack(new Request(url, { headers: { cookie } }), url, linking.claimOf(state)!)).headers.get("location");
}

test("the Roblox link: an issued token without identify fails before reading the user", async () => {
  fake.handler = r => r.path === "/oauth2/token" ? { body: { access_token: "at", scope: "guilds" } } : undefined;
  const before = sent();
  assert.equal(await robloxDiscordBack(fake.url), "/roblox/link/notice?why=failed#");
  assert.deepEqual(fake.requests.slice(before).map(r => r.path), ["/oauth2/token"]);
});

test("the Roblox link: held, Discord's step fails as Discord not answering does, and sign-in goes on", async () => {
  fake.handler = r => r.path === "/oauth2/token" ? { body: { access_token: "at" } } : r.path === "/users/@me" ? { body: { id: "300000000000000001", username: "ana" } } : undefined;
  assert.equal(await robloxDiscordBack(fake.url), "/roblox/link#");
  const down = await robloxDiscordBack(closed);
  flood("roblox-link");
  const before = sent();
  assert.equal(await robloxDiscordBack(fake.url), down);
  assert.equal(down, "/roblox/link/notice?why=failed#");
  assert.equal(sent(), before);
  // Web sign-in's code exchange is its own class.
  assert.equal((await guardedFetch({ who: "web-signin", route: "POST /oauth2/token" }, "http://discord.test/", {}, answer(200))).status, 200);
  botsGoOn();
});

// 2026-12-05: Discord's edge answered the Worker's code exchanges 503 with no JSON (its status page green). A 5xx means
// the code wasn't consumed: asked once more, and the person told Discord is having trouble, not that it refused.
const edge503 = (page = "<html><body>upstream connect error</body></html>", headers: Record<string, string> = {}) =>
  ({ status: 503, body: page, headers: { "content-type": "text/html", server: "cloudflare", "cf-ray": "8f00000000000000-SJC", ...headers } });
const tokenCalls = () => fake.find("POST", "/oauth2/token").length;

test("token exchange: one 503 is asked once more; the retry's token is used, and no 5xx counts as invalid", async t => {
  const warn = t.mock.method(console, "warn", () => {});
  let calls = 0;
  fake.handler = r => r.path === "/oauth2/token" ? (++calls === 1 ? edge503() : { body: { access_token: "fresh", refresh_token: "next", expires_in: 3600 } }) : undefined;
  const { auth, session } = signinAuth(fake.url);
  const before = tokenCalls();
  assert.equal(await auth.accessToken(session("ana", "good")), "fresh");
  assert.equal(tokenCalls() - before, 2);
  const counted = takeDiscordResponses();
  assert.deepEqual([counted.responses, counted.invalid], [2, 0]);
  const logged = JSON.parse(warn.mock.calls[0]!.arguments[0] as string);
  assert.deepEqual([logged.type, logged.status, logged.server, logged.cfRay, logged.blocked, logged.retry], ["discord_token_unavailable", 503, "cloudflare", "8f00000000000000-SJC", false, true]);
});

test("token exchange: 503 twice fails the sign-in as discord_unavailable (503) at token, not refused", async t => {
  t.mock.method(console, "warn", () => {});
  fake.handler = r => r.path === "/oauth2/token" ? edge503() : undefined;
  const before = tokenCalls();
  const error = await signinAuth(fake.url).finish("code");
  assert.ok(error instanceof SigninError);
  assert.deepEqual([error.status, error.code, error.stage, error.discordStatus], [503, "discord_unavailable", "token", 503]);
  assert.match(error.message, /Discord is having trouble/);
  assert.equal(tokenCalls() - before, 2, "one retry, no more");
  assert.equal(takeDiscordResponses().invalid, 0);
});

test("token exchange: a retry Discord answers invalid_grant is reported as it is", async t => {
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  fake.handler = r => r.path === "/oauth2/token" ? (++calls === 1 ? edge503() : { status: 400, body: { error: "invalid_grant" } }) : undefined;
  const error = await signinAuth(fake.url).finish("code");
  assert.deepEqual([error.code, error.discordStatus, error.discordError], ["discord_refused", 400, "invalid_grant"]);
  assert.equal(calls, 2);
});

test("token exchange: a block page, a 429 or a long Retry-After is never asked again", async t => {
  t.mock.method(console, "warn", () => {});
  const once = async (answer: () => ReturnType<typeof edge503> | { status: number; body: unknown; headers?: Record<string, string> }) => {
    fake.handler = r => r.path === "/oauth2/token" ? answer() : undefined;
    const before = tokenCalls();
    const error = await signinAuth(fake.url).finish("code");
    assert.equal(tokenCalls() - before, 1);
    return error;
  };
  const blocked = await once(() => edge503("<html><title>Access denied | discord.com used Cloudflare to restrict access</title>Error code 1015 You are being rate limited</html>"));
  assert.deepEqual([blocked.code, blocked.discordError], ["discord_unavailable", "cf_1015"]);
  const limited = await once(() => ({ status: 429, body: { retry_after: 5, global: true }, headers: { "x-ratelimit-scope": "global" } }));
  assert.equal(limited.code, "discord_refused");
  const later = await once(() => edge503(undefined, { "retry-after": "30" }));
  assert.equal(later.code, "discord_unavailable");
});

test("token exchange: held by the guard, the retry isn't sent either", async t => {
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  fake.handler = r => { if (r.path !== "/oauth2/token") return undefined; calls++; flood("web-refresh"); return edge503(); };
  const { auth, session } = signinAuth(fake.url);
  await assert.rejects(auth.accessToken(session("ana", "good")), DiscordHeldError);
  assert.equal(calls, 1);
});
