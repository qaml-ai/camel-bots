import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Db } from "../src/db.ts";
import { checkPassword, hashPassword, PASSWORD_CONCURRENCY } from "../src/api/passwords.ts";

const account = { user: "pw_test", email: "reviewer@example.test", password: "test-password-long-enough" };
const ip = "198.51.100.77";
const privateError = `private database detail ${ip} ${account.email} ${account.password}`;
const hash = await hashPassword(account.password);
const wrong = { error: "That email and password don't match an account." };
type Failure = "read" | "record_failure" | "clear_success" | "prune" | "credentials";

function fixture(failures: Failure[] = [], scope?: "ip" | "ip_email" | "email") {
  const calls: Failure[] = [];
  const db = { query: async (text: string, params: unknown[] = []) => {
    const sql = text.trim();
    const operation: Failure = sql.startsWith("select user_id") ? "credentials"
      : sql.startsWith("select") ? "read"
        : sql.startsWith("insert") ? "record_failure"
          : sql.includes("where scope") ? "clear_success" : "prune";
    calls.push(operation);
    if (failures.includes(operation)) throw Object.assign(new Error(privateError), { code: "42P01" });
    if (operation === "read") return { rows: [{ ip: scope === "ip", ip_email: scope === "ip_email", email: scope === "email" }] };
    if (operation === "credentials") return { rows: params[0] === account.email ? [{ user_id: account.user, hash }] : [] };
    return { rows: [] };
  } } as unknown as Db;
  return { db, calls, check: (password = account.password, email = account.email) => checkPassword(db, ip, email, password) };
}

function warnings(t: TestContext) {
  const messages: string[] = [];
  t.mock.method(console, "warn", (message: string) => messages.push(message));
  return messages;
}

test("valid credentials work when the password limiter table cannot be read or cleared", async t => {
  const messages = warnings(t);
  for (const failures of [["read"], ["clear_success"], ["read", "clear_success"]] as Failure[][]) {
    const f = fixture(failures);
    assert.deepEqual(await f.check(), { user: account.user });
    assert.ok(f.calls.includes("credentials"));
    assert.ok(f.calls.includes("clear_success"));
  }
  assert.deepEqual(messages.map(message => JSON.parse(message)), [
    { type: "password_rate_limit_unavailable", reason: "read" },
    { type: "password_rate_limit_unavailable", reason: "clear_success" },
    { type: "password_rate_limit_unavailable", reason: "read" },
    { type: "password_rate_limit_unavailable", reason: "clear_success" },
  ]);
  for (const value of [ip, account.email, account.password, privateError]) assert.equal(messages.some(message => message.includes(value)), false);
});

test("wrong and unknown credentials stay refused when limiter recording and cleanup fail", async t => {
  const messages = warnings(t);
  // Make pruning due again after each failure without changing production module state.
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = fixture(["read", "record_failure", "prune"]);
  for (const email of [account.email, "unknown@example.test"]) {
    now += 600_001;
    assert.deepEqual(await f.check("wrong-password", email), wrong);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.equal(f.calls.filter(call => call === "credentials").length, 2);
  assert.equal(f.calls.filter(call => call === "record_failure").length, 2);
  assert.equal(f.calls.filter(call => call === "prune").length, 2);
  assert.deepEqual(messages.map(message => JSON.parse(message).reason).sort(), ["prune", "prune", "read", "read", "record_failure", "record_failure"]);
  for (const message of messages) {
    assert.deepEqual(Object.keys(JSON.parse(message)).sort(), ["reason", "type"]);
    for (const value of [ip, account.email, account.password, privateError]) assert.equal(message.includes(value), false);
  }
});

test("a confirmed exhausted password quota still refuses before checking credentials", async t => {
  const messages = warnings(t);
  t.mock.method(console, "log", () => {});
  for (const scope of ["ip", "ip_email", "email"] as const) {
    const f = fixture([], scope);
    assert.deepEqual(await f.check(), { error: "Too many sign-in attempts. Try again in a few minutes.", limited: true });
    assert.deepEqual(f.calls, ["read"]);
  }
  assert.deepEqual(messages, []);
});

test("limiter outages still respect password verification concurrency", async t => {
  warnings(t);
  const f = fixture(["read", "clear_success"]);
  const admitted = PASSWORD_CONCURRENCY.running + PASSWORD_CONCURRENCY.waiting;
  const results = await Promise.all(Array.from({ length: admitted + 5 }, () => f.check()));
  assert.equal(results.filter(result => "user" in result).length, admitted);
  assert.equal(results.filter(result => "limited" in result && result.limited).length, 5);
  assert.ok(results.every(result => "user" in result || result.error === "Sign-in is busy right now. Try again in a moment."));
});

test("credential database failures still fail sign-in instead of allowing access", async t => {
  warnings(t);
  const f = fixture(["read", "credentials"]);
  await assert.rejects(f.check(), { message: privateError });
  assert.deepEqual(f.calls, ["read", "credentials"]);
});
