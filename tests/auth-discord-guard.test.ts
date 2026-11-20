import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { Auth } from "../src/api/auth.ts";
import type { Db } from "../src/db.ts";
import { resetDiscordGuard, takeDiscordResponses } from "../src/discord/invalid-requests.ts";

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
