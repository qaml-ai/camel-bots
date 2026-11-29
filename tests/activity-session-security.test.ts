import assert from "node:assert/strict";
import { test } from "node:test";
import { Activities, ActivitySessionInput } from "../src/api/activity.ts";
import { ApiError } from "../src/api/http.ts";
import type { PublicRequestLimiter } from "../src/api/public-limits.ts";
import { resetDiscordGuard } from "../src/discord/invalid-requests.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";

const APP = "500000000000000001", OTHER = "500000000000000002";
const input = { app: APP, code: "a".repeat(30), instance: "voice:1" };
const origin = "https://bots.example.test";

function fixture(startLimiter?: PublicRequestLimiter) {
  const state = { now: Date.parse("2026-11-29T12:00:12Z"), exchanges: 0, databaseReads: 0 };
  const activity = (app = APP) => new Activities({
    db: { query: async () => { state.databaseReads++; throw new Error("Unexpected database read"); } } as never,
    vault: {} as never, secret: "test", pages: {} as never, auth: {} as never,
    rest: async () => { throw new Error("Unexpected Discord instance read"); },
    discord: { clientId: app, clientSecret: "test", apiBase: "https://discord.example.test/api/v10" },
    clock: () => state.now, startLimiter,
    fetch: (async () => { state.exchanges++; return new Response(null, { status: 503 }); }) as typeof fetch,
  });
  return { state, activity };
}

function request(value: unknown = input, ip = "192.0.2.1", headers: Record<string, string> = {}) {
  return new Request(origin + "/activity/api/session", {
    method: "POST", body: JSON.stringify(value), headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...headers },
  });
}

async function rejected(work: Promise<unknown>, status: number, code: string) {
  await assert.rejects(work, error => error instanceof ApiError && error.status === status && error.code === code);
}

test("Activity ancestors accept Discord shell/proxy origins and reject lookalikes and non-origins", () => {
  for (const ancestors of [undefined, [], ["https://discord.com"], [`https://${APP}.discordsays.com`, "https://canary.discord.com"]]) {
    assert.ok(ActivitySessionInput.safeParse({ ...input, ancestors }).success);
  }
  for (const ancestor of [
    "http://discordsays.com", "https://discordsays.com.evil.test", "https://evildiscordsays.com", "https://evil.test",
    "https://discord.com/path", "https://discord.com/", "https://discord.com?token=private", "https://discord.com#private",
    "https://discord.com:444", "https://someone@discord.com", "null", "file://",
  ]) {
    assert.equal(ActivitySessionInput.safeParse({ ...input, ancestors: [ancestor] }).success, false, ancestor);
  }
});

test("Activity limits the actual JSON bytes before any database read or exchange", async t => {
  t.mock.method(console, "log", () => {});
  const f = fixture();
  for (const headers of [{}, { "content-length": "1" }] as Array<Record<string, string>>) {
    await rejected(f.activity().start(request({ ...input, padding: "x".repeat(2048) }, "192.0.2.1", headers)), 413, "body_too_large");
  }
  await rejected(f.activity().start(request({ ...input, ancestors: ["https://evil.test"] })), 400, "invalid_request");
  assert.equal(f.state.exchanges, 0);
  assert.equal(f.state.databaseReads, 0);
});

test("each request-scoped Activity checks the shared IP limiter before reading its body", async t => {
  t.mock.method(console, "log", () => {});
  t.after(() => { resetDiscordGuard(); takeLimitHits(); });
  const calls: Array<[string, string]> = [];
  const f = fixture({ take: async (kind, key) => {
    calls.push([kind, key]);
    if (calls.length > 1) throw new ApiError(429, "activity_rate_limited", "Wait a minute.", undefined, 48);
  } });
  await rejected(f.activity().start(request({}, "2001:db8::1")), 400, "invalid_request");
  const denied = request(input, "2001:0db8:0:0::2");
  await rejected(f.activity().start(denied), 429, "activity_rate_limited");
  assert.equal(denied.bodyUsed, false);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]![0], "activity_ip");
  assert.deepEqual(calls[1], calls[0], "IPv6 privacy addresses share the same /64");
  assert.equal(f.state.exchanges, 0);
  assert.equal(f.state.databaseReads, 0);
});

test("each request-scoped Activity checks the shared app/instance limiter across addresses", async t => {
  t.mock.method(console, "log", () => {});
  t.after(() => { resetDiscordGuard(); takeLimitHits(); });
  const calls: Array<[string, string]> = [], instances = new Set<string>();
  const f = fixture({ take: async (kind, key) => {
    calls.push([kind, key]);
    if (kind !== "activity_instance") return;
    if (instances.has(key)) throw new ApiError(429, "activity_rate_limited", "Wait a minute.", undefined, 48);
    instances.add(key);
  } });
  await rejected(f.activity().start(request()), 503, "discord_unavailable");
  await assert.rejects(f.activity().start(request(input, "198.51.100.1")), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429); assert.equal(error.code, "activity_rate_limited"); assert.equal(error.retryAfter, 48);
    return true;
  });
  assert.equal(f.state.exchanges, 1);
  await rejected(f.activity().start(request({ ...input, instance: "voice:2" })), 503, "discord_unavailable");
  await rejected(f.activity(OTHER).start(request({ ...input, app: OTHER })), 503, "discord_unavailable");
  assert.deepEqual(calls.filter(([kind]) => kind === "activity_instance"), [
    ["activity_instance", `${APP}:voice:1`], ["activity_instance", `${APP}:voice:1`],
    ["activity_instance", `${APP}:voice:2`], ["activity_instance", `${OTHER}:voice:1`],
  ]);
  assert.equal(f.state.exchanges, 3);
  assert.equal(f.state.databaseReads, 0);
});

test("an unavailable shared limiter warns and lets the Activity reach Discord", async t => {
  t.mock.method(console, "log", () => {});
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  t.after(() => { resetDiscordGuard(); takeLimitHits(); });
  for (const failure of [new ApiError(503, "rate_limit_unavailable", "private error text", undefined, 5), new Error("private error text")]) {
    const f = fixture({ take: async () => { throw failure; } });
    const opened = request();
    // The fixture's Discord is unavailable; reaching it proves the limiter failure did not stop sign-in.
    await rejected(f.activity().start(opened), 503, "discord_unavailable");
    assert.equal(opened.bodyUsed, true);
    assert.equal(f.state.exchanges, 1);
    assert.equal(f.state.databaseReads, 0);
  }
  assert.deepEqual(warnings.map(line => JSON.parse(line)), [
    { type: "activity_rate_limit_unavailable", kind: "activity_ip", status: 503 },
    { type: "activity_rate_limit_unavailable", kind: "activity_instance", status: 503 },
    { type: "activity_rate_limit_unavailable", kind: "activity_ip", status: null },
    { type: "activity_rate_limit_unavailable", kind: "activity_instance", status: null },
  ]);
  assert.ok(warnings.every(line => !line.includes("private error text") && !line.includes("192.0.2.1")));
});
