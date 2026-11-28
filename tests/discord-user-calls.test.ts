// Discord calls as the user (Auth.discord): /users/@me/guilds behind GET /api/guilds and a server's channels.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Auth } from "../src/api/auth.ts";
import { ApiError } from "../src/api/http.ts";

type Answer = { status: number; body?: unknown; headers?: Record<string, string>; delayMs?: number };
let answers: Answer[] = [];
let calls = 0;
const discord = createServer((_req, res: ServerResponse) => {
  calls++;
  const answer = answers.shift() ?? { status: 200, body: [] };
  setTimeout(() => {
    res.writeHead(answer.status, { "content-type": typeof answer.body === "string" ? "text/html" : "application/json", ...answer.headers });
    res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? null));
  }, answer.delayMs ?? 0);
});
await new Promise<void>(resolve => discord.listen(0, "127.0.0.1", resolve));
after(() => discord.close());

const auth = new Auth({
  db: null as never, publicUrl: "https://bots.example", clientId: "c", clientSecret: "s", sessionSecret: "x".repeat(32),
  apiBase: `http://127.0.0.1:${(discord.address() as AddressInfo).port}`,
});

/** Runs `run` with console.error and console.warn (where a 429 goes) captured: their lines, parsed, in order. */
async function logged<T>(run: () => Promise<T>): Promise<{ result: T | ApiError; lines: Array<Record<string, unknown>> }> {
  const lines: Array<Record<string, unknown>> = [];
  const { error, warn } = console;
  console.error = console.warn = (line: string) => void lines.push(JSON.parse(line));
  try { return { result: await run().catch(error => error as ApiError), lines }; }
  finally { console.error = error; console.warn = warn; }
}

const reset = (...next: Answer[]) => { answers = next; calls = 0; };

test("the same call asked again while one is under way shares its answer", async () => {
  reset({ status: 200, body: [{ id: "1" }], delayMs: 50 }, { status: 200, body: [{ id: "2" }] });
  const both = await Promise.all([auth.discord("token-a", "/users/@me/guilds"), auth.discord("token-a", "/users/@me/guilds")]);
  assert.deepEqual(both, [[{ id: "1" }], [{ id: "1" }]]);
  assert.equal(calls, 1);
  // Once answered, it is asked anew (no cache); another user's call is its own.
  reset({ status: 200, body: [{ id: "3" }] }, { status: 200, body: [{ id: "4" }] });
  assert.deepEqual(await auth.discord("token-a", "/users/@me/guilds"), [{ id: "3" }]);
  assert.deepEqual(await auth.discord("token-b", "/users/@me/guilds"), [{ id: "4" }]);
  assert.equal(calls, 2);
});

test("a short rate limit is waited out once; its failure is logged without the token", async () => {
  reset({ status: 429, body: { message: "You are being rate limited.", retry_after: 0.05, global: false }, headers: { "x-ratelimit-scope": "user" } }, { status: 200, body: [] });
  const { result, lines } = await logged(() => auth.discord("secret-token", "/users/@me/guilds"));
  assert.deepEqual(result, []);
  assert.equal(calls, 2);
  assert.equal(lines.length, 1);
  const { ms, ...line } = lines[0];
  assert.equal(typeof ms, "number");
  assert.deepEqual(line, { type: "discord_user_failed", path: "/users/@me/guilds", attempt: 1, status: 429, code: null, message: "You are being rate limited.", retryAfter: 0.05, scope: "user" });
  assert.ok(!JSON.stringify(lines).includes("secret-token"));
});

test("a longer rate limit is a 429 with its Retry-After", async () => {
  reset({ status: 429, body: { message: "You are being rate limited.", retry_after: 7.2, global: false } });
  const { result } = await logged(() => auth.discord("token-a", "/users/@me/guilds"));
  assert.ok(result instanceof ApiError);
  assert.deepEqual([result.status, result.code, result.retryAfter], [429, "rate_limited", 8]);
  // A second one after the wait, too.
  reset({ status: 429, body: { retry_after: 0.01 } }, { status: 429, body: { retry_after: 0.01 } });
  const again = await logged(() => auth.discord("token-a", "/users/@me/guilds"));
  assert.deepEqual([(again.result as ApiError).status, (again.result as ApiError).retryAfter, calls, again.lines.map(line => line.attempt)], [429, 1, 2, [1, 2]]);
});

test("Discord failing is a 503 to ask again; another answer a 502; both logged with Discord's code", async () => {
  reset({ status: 502, body: "<html>Bad gateway</html>" });
  const down = await logged(() => auth.discord("token-a", "/users/@me/guilds"));
  assert.ok(down.result instanceof ApiError);
  assert.deepEqual([down.result.status, down.result.code, down.result.retryAfter], [503, "discord_unavailable", 2]);
  assert.deepEqual([down.lines[0].status, down.lines[0].json], [502, false]);

  reset({ status: 403, body: { message: "Missing Access", code: 50001 } });
  const refused = await logged(() => auth.discord("token-a", "/users/@me/guilds"));
  assert.deepEqual([(refused.result as ApiError).status, (refused.result as ApiError).code], [502, "discord_error"]);
  assert.deepEqual([refused.lines[0].status, refused.lines[0].code, refused.lines[0].message], [403, 50001, "Missing Access"]);

  reset({ status: 401, body: { message: "401: Unauthorized", code: 0 } });
  assert.equal(((await logged(() => auth.discord("token-a", "/users/@me/guilds"))).result as ApiError).status, 401);
});
