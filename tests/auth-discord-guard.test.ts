import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { Auth } from "../src/api/auth.ts";
import type { Db } from "../src/db.ts";
import { CLASS_ACTOR_MAX, CLASS_INVALID_MAX, discordRoom, resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";

test("Discord user reads report each answer to the invalid-request guard and keep their API errors", async t => {
  resetDiscordGuard(); takeDiscordResponses();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  t.mock.method(console, "error", () => {});
  const auth = new Auth({ db: {} as Db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const path = "/users/@me/guilds", token = randomBytes(24).toString("hex");
  let answer = Response.json([]);
  const sent = t.mock.method(globalThis, "fetch", async () => answer);
  const read = () => auth.discord(token, path);
  assert.deepEqual(await read(), []);

  for (const [status, scope, expected, code, message, retryAfter] of [
    [401, "", 401, "unauthenticated", "Discord no longer accepts this sign-in: sign in again", undefined],
    [403, "", 502, "discord_error", "Discord answered 403", undefined],
    [429, "user", 429, "rate_limited", "Discord is rate limiting this; try again in 5 s", 5],
    [429, "shared", 429, "rate_limited", "Discord is rate limiting this; try again in 5 s", 5],
  ] as const) {
    answer = Response.json(status === 429 ? { retry_after: 4.5 } : {}, { status, headers: scope ? { "x-ratelimit-scope": scope } : {} });
    await assert.rejects(read, { status: expected, code, message, retryAfter });
  }
  assert.equal(sent.mock.callCount(), 5);
  assert.deepEqual(takeDiscordResponses(), { responses: 5, invalid: 3, unauthorized: 1, forbidden: 1, limited: 1, sharedLimited: 1,
    routes: { "GET /users/@me/guilds": 3 }, held: 0, botHeld: 0, repeated: 0 });
});

test("A person's refused guild reads hold only that person, and a shared 429 costs them nothing", async t => {
  resetDiscordGuard(); takeDiscordResponses();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  let lastLog = "";
  t.mock.method(console, "error", (line: string) => { lastLog = line; });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const auth = new Auth({ db: {} as Db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const path = "/users/@me/guilds", token = randomBytes(24).toString("hex");
  const cap = CLASS_ACTOR_MAX["user-tokens"];
  const read = () => auth.discord(token, path, { actor: "person-a" });
  let reply = () => Response.json({ retry_after: 5 }, { status: 429, headers: { "x-ratelimit-scope": "shared" } });
  const sent = t.mock.method(globalThis, "fetch", async () => reply());
  await assert.rejects(read, { status: 429, code: "rate_limited" });
  now += 5_000; // Let the turn reopen before testing the guard's refusal count.
  reply = () => new Response(null, { status: 401 });
  for (let i = 0; i < cap; i++) await assert.rejects(read, { status: 401, code: "unauthenticated" });
  await assert.rejects(read, { status: 503, code: "discord_unavailable" });
  assert.equal(JSON.parse(lastLog).held, true);
  assert.equal(sent.mock.callCount(), cap + 1);
  reply = () => Response.json([]);
  assert.deepEqual(await auth.discord(randomBytes(24).toString("hex"), path, { actor: "person-b" }), []);
  assert.equal(sent.mock.callCount(), cap + 2);
});

test("Refused user reads hold the class at its cap and leave room for sign-in and bots", async t => {
  resetDiscordGuard(); takeDiscordResponses();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  let lastLog = "";
  t.mock.method(console, "error", (line: string) => { lastLog = line; });
  const auth = new Auth({ db: {} as Db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const path = "/users/@me/guilds", token = randomBytes(24).toString("hex");
  const cap = CLASS_INVALID_MAX["user-tokens"];
  let replyStatus = 401;
  const sent = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: replyStatus }));
  const read = () => auth.discord(token, path);
  for (let i = 0; i < cap; i++) await assert.rejects(read, { status: 401, code: "unauthenticated" });
  await assert.rejects(read, { status: 503, code: "discord_unavailable", message: "Couldn't reach Discord; try again", retryAfter: 2 });
  assert.equal(sent.mock.callCount(), cap);
  const { type, held, status } = JSON.parse(lastLog);
  assert.deepEqual({ type, held, status }, { type: "discord_user_failed", held: true, status: null });
  const counts = takeDiscordResponses();
  assert.equal(counts.unauthorized, cap); assert.equal(counts.botHeld, 1);
  assert.doesNotThrow(() => discordRoom("GET /channels/1", "somebot", false));
  replyStatus = 200;
  await assert.rejects(auth.discord(token, "/users/@me"), { status: 503, code: "discord_unavailable" });
  assert.deepEqual(await auth.discord(token, "/users/@me", { issued: { who: "web-signin" } }), {});
  assert.equal(sent.mock.callCount(), cap + 1);
  assert.equal(takeDiscordResponses().responses, 1);
});

function turnAuth(t: TestContext) {
  resetDiscordGuard(); takeDiscordResponses(); takeLimitHits();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); takeLimitHits(); });
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  return new Auth({ db: {} as Db, publicUrl: "https://example.test", apiBase: "https://discord.example.test/api/v10", clientId: "test",
    clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
}

test("A person's reads of one path take turns across tokens and wait for Discord's reset", async t => {
  const auth = turnAuth(t), path = "/users/@me/guilds", actor = "person-a";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let inFlight = 0, peak = 0, firstAnsweredAt = 0, secondSentAt = 0;
  const sent = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const bearer = new Headers(init.headers).get("authorization");
    if (bearer !== "Bearer first" && bearer !== "Bearer second") return Response.json([]);
    peak = Math.max(peak, ++inFlight);
    try {
      if (bearer === "Bearer first") {
        await gate;
        firstAnsweredAt = performance.now();
        return Response.json([], { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "0.2" } });
      }
      secondSentAt = performance.now();
      return Response.json([]);
    } finally {
      inFlight--;
    }
  });
  const reads = Promise.allSettled([auth.discord("first", path, { actor }), auth.discord("second", path, { actor })]);
  try {
    await tick();
    assert.equal(sent.mock.callCount(), 1);
    const independent = Promise.all([
      auth.discord("other-person", path, { actor: "person-b" }),
      auth.discord("other-path", "/users/@me", { actor }),
    ]);
    assert.deepEqual(await Promise.race([independent, tick()]), [[], []]);
    assert.equal(sent.mock.callCount(), 3);
  } finally {
    release();
    await reads;
  }
  assert.deepEqual(await reads, [{ status: "fulfilled", value: [] }, { status: "fulfilled", value: [] }]);
  assert.equal(sent.mock.callCount(), 4);
  assert.equal(peak, 1);
  assert.ok(secondSentAt - firstAnsweredAt >= 150, "the second read waited for the reset");
});

test("A fifth read in one person's turn is rejected before Discord answers", async t => {
  const auth = turnAuth(t), path = "/users/@me/guilds", actor = "person-a";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent = t.mock.method(globalThis, "fetch", async () => {
    await gate;
    return Response.json([]);
  });
  const read = (i: number) => auth.discord(`token-${i}`, path, { actor });
  const accepted = Promise.allSettled(Array.from({ length: 4 }, (_, i) => read(i)));
  const refused = assert.rejects(read(4), { status: 429, code: "rate_limited" });
  try {
    assert.equal(await Promise.race([refused.then(() => true), tick()]), true);
    assert.equal(sent.mock.callCount(), 1);
    assert.deepEqual(takeLimitHits(), [{ limit: "discord_user_reads", bot: null, owner: actor, value: 4, n: 1 }]);
  } finally {
    release();
    await Promise.allSettled([accepted, refused]);
  }
  assert.deepEqual(await accepted, Array.from({ length: 4 }, () => ({ status: "fulfilled", value: [] })));
  assert.equal(sent.mock.callCount(), 4);
});

test("A Discord reset more than three seconds away rejects the next read without sending it", async t => {
  const auth = turnAuth(t), path = "/users/@me/guilds", actor = "person-a";
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const sent = t.mock.method(globalThis, "fetch", async () =>
    Response.json([], { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "5" } }));
  assert.deepEqual(await auth.discord("first", path, { actor }), []);
  const refused = assert.rejects(auth.discord("second", path, { actor }), { status: 429, code: "rate_limited", retryAfter: 5 });
  assert.equal(await Promise.race([refused.then(() => true), tick()]), true);
  assert.equal(sent.mock.callCount(), 1);
  assert.deepEqual(takeLimitHits(), [{ limit: "discord_user_reads", bot: null, owner: actor, value: 3_000, n: 1 }]);
});

test("A read in a turn retries a short user-scoped Discord 429 once", async t => {
  const auth = turnAuth(t);
  const sendTimes: number[] = [];
  const sent = t.mock.method(globalThis, "fetch", async () => {
    sendTimes.push(performance.now());
    if (sendTimes.length === 1) return Response.json({ retry_after: 0.3 }, { status: 429, headers: { "x-ratelimit-scope": "user" } });
    return Response.json([]);
  });
  assert.deepEqual(await auth.discord("token", "/users/@me/guilds", { actor: "person-a" }), []);
  assert.equal(sent.mock.callCount(), 2);
  assert.ok(sendTimes[1] - sendTimes[0] >= 250, "the retry waited for the 429's cooldown");
});

test("Reads without an actor can be in flight together", async t => {
  const auth = turnAuth(t), path = "/users/@me/guilds";
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent = t.mock.method(globalThis, "fetch", async () => {
    await gate;
    return Response.json([]);
  });
  const reads = Promise.allSettled([auth.discord("first", path), auth.discord("second", path)]);
  try {
    await tick();
    assert.equal(sent.mock.callCount(), 2);
  } finally {
    release();
    await reads;
  }
  assert.deepEqual(await reads, [{ status: "fulfilled", value: [] }, { status: "fulfilled", value: [] }]);
});

test("a Discord 401 drops only the web session tokens that Discord refused", async t => {
  resetDiscordGuard(); takeDiscordResponses();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  t.mock.method(console, "error", () => {});
  const logs: string[] = [];
  t.mock.method(console, "log", (line: string) => logs.push(line));
  const session = { id: "web-session", user: { id: "300000000000000001", name: "User", avatarUrl: null } };
  let sealed: string | null;
  const updates: string[] = [];
  const db = { query: async (sql: string, [id, version]: string[]) => {
    if (sql === "select discord_tokens from sessions where id = $1") return { rows: [{ discord_tokens: sealed }] };
    assert.equal(sql.replace(/\s+/g, " "), "update sessions set discord_tokens = null where id = $1 and encode(sha256(convert_to(discord_tokens, 'UTF8')), 'hex') = $2");
    updates.push(id);
    const matches = sealed !== null && createHash("sha256").update(sealed).digest("hex") === version;
    if (matches) sealed = null;
    return { rowCount: matches ? 1 : 0 };
  } } as unknown as Db;
  const auth = new Auth({ db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const freshTokens = () => auth["encrypt"]({ access: randomBytes(24).toString("hex"), expiresAt: Date.now() + 3600_000 });
  sealed = freshTokens();
  const token = await auth.accessToken(session);
  let status = 401;
  t.mock.method(globalThis, "fetch", async () => Response.json(status === 429 ? { retry_after: 5 } : {}, { status }));
  const read = (token: string) => auth.discord(token, "/users/@me/guilds");
  const refused = { status: 401, code: "unauthenticated", message: "Discord no longer accepts this sign-in: sign in again" };
  await assert.rejects(read(randomBytes(24).toString("hex")), refused);
  for (const [answer, expected, code] of [[403, 502, "discord_error"], [429, 429, "rate_limited"], [502, 503, "discord_unavailable"]] as const) {
    status = answer;
    await assert.rejects(read(token), { status: expected, code });
  }
  assert.deepEqual(updates, []);

  // Another request refreshed the session while the old token was in use.
  sealed = freshTokens();
  const refreshed = await auth.accessToken(session);
  status = 401;
  await assert.rejects(read(token), refused);
  assert.ok(sealed !== null);
  assert.deepEqual(logs, []);
  await assert.rejects(read(refreshed), refused);
  assert.deepEqual(updates, [session.id, session.id]);
  assert.deepEqual(logs, [JSON.stringify({ type: "discord_tokens_dropped" })]);
  await assert.rejects(auth.accessToken(session), { status: 403, code: "discord_required", message: "Sign in with Discord again to see your servers." });
  const password = { id: "password-session", user: { ...session.user, id: "pw_user" } };
  await assert.rejects(auth.accessToken(password), { status: 403, code: "discord_required", message: "This account signed in with a password: sign in with Discord to use your Discord servers" });
  await assert.rejects(read(refreshed), refused);
  assert.equal(updates.length, 2);
});
