import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { Auth } from "../src/api/auth.ts";
import type { Db } from "../src/db.ts";
import { CLASS_ACTOR_MAX, CLASS_INVALID_MAX, discordRoom, resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";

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
  const auth = new Auth({ db: {} as Db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const path = "/users/@me/guilds", token = randomBytes(24).toString("hex");
  const cap = CLASS_ACTOR_MAX["user-tokens"];
  const read = () => auth.discord(token, path, { actor: "person-a" });
  let reply = () => Response.json({ retry_after: 5 }, { status: 429, headers: { "x-ratelimit-scope": "shared" } });
  const sent = t.mock.method(globalThis, "fetch", async () => reply());
  await assert.rejects(read, { status: 429, code: "rate_limited" });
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

test("An issued read does not retry a short Discord 429", async t => {
  resetDiscordGuard(); takeDiscordResponses();
  t.after(() => { resetDiscordGuard(); takeDiscordResponses(); });
  t.mock.method(console, "error", () => {});
  const auth = new Auth({ db: {} as Db, publicUrl: "https://example.test", clientId: "test", clientSecret: "", sessionSecret: randomBytes(32).toString("hex") });
  const sent = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ retry_after: 0.3 }, { status: 429, headers: { "x-ratelimit-scope": "user" } }));
  await assert.rejects(auth.discord("token", "/users/@me", { issued: { who: "web-signin", actor: "203.0.113.1" } }),
    { status: 429, code: "rate_limited" });
  assert.equal(sent.mock.callCount(), 1);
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
