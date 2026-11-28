// Ops events' limits a minute on a node (src/ops/events.ts): sign-in failures, which anyone can cause, have their own,
// so a flood of them can't crowd the other kinds out of the minute. On Postgres; the clock held at one minute.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { APP_ERROR_PER_MINUTE, clip, CREATE_FLOW_STEP_PER_MINUTE, MCP_CONSENT_PER_MINUTE, opsEvent, PER_MINUTE, scrub, SIGNIN_FAILED_PER_MINUTE } from "../src/ops/events.ts";
import { testDatabase } from "./storage-helpers.ts";

test("sign-in failures past their own limit are dropped before they take places from the other kinds", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const counts = async () => Object.fromEntries((await db.query("select kind, count(*)::int as n from ops_events group by kind")).rows.map(row => [row.kind, row.n]));
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 12, 12, 0, 5) });
  try {
    // A flood of failed sign-ins: only their own limit is kept, and only that many count toward the minute.
    for (let i = 0; i < SIGNIN_FAILED_PER_MINUTE + 50; i++) await opsEvent(db, "signin_failed", "signin_expired", { stage: "state" });
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE });
    // So every other kind still has the rest of the minute, and no more: the shared limit is as it was.
    for (let i = 0; i < PER_MINUTE; i++) await opsEvent(db, "http_5xx", null, { method: "GET", route: "/api/bots", status: 500 });
    await opsEvent(db, "builder_send", "300000000000000001");
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE, http_5xx: PER_MINUTE - SIGNIN_FAILED_PER_MINUTE });
    // The next minute, both start again.
    mock.timers.tick(60_000);
    await opsEvent(db, "signin_failed", "signin_cancelled", { stage: "callback", discordError: "access_denied" });
    await opsEvent(db, "builder_send", "300000000000000001");
    assert.deepEqual(await counts(), { signin_failed: SIGNIN_FAILED_PER_MINUTE + 1, http_5xx: PER_MINUTE - SIGNIN_FAILED_PER_MINUTE, builder_send: 1 });
  } finally {
    mock.timers.reset();
  }
});

test("every kind with a limit of its own, flooding at once, leaves half the minute to the others", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const counts = async () => Object.fromEntries((await db.query("select kind, count(*)::int as n from ops_events group by kind")).rows.map(row => [row.kind, row.n]));
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 9, 20, 12, 0, 5) });
  try {
    for (let i = 0; i < 100; i++) {
      await opsEvent(db, "signin_failed", "signin_expired", { stage: "state" });
      await opsEvent(db, "create_flow_step", "300000000000000001", { step: "describe" });
      await opsEvent(db, "app_error", null, { stage: "startup", reason: "timeout", page: "home" });
      await opsEvent(db, "mcp_consent", "300000000000000001", { allowed: false, resource: "bots" });
    }
    const limited = SIGNIN_FAILED_PER_MINUTE + CREATE_FLOW_STEP_PER_MINUTE + APP_ERROR_PER_MINUTE + MCP_CONSENT_PER_MINUTE;
    assert.ok(limited * 2 <= PER_MINUTE, "they take half the minute at most");
    for (let i = 0; i < PER_MINUTE; i++) await opsEvent(db, "http_5xx", null, { method: "GET", route: "/api/bots", status: 500 });
    await opsEvent(db, "smoke_failed", "pippy", { release: 1 });
    assert.deepEqual(await counts(), {
      signin_failed: SIGNIN_FAILED_PER_MINUTE, create_flow_step: CREATE_FLOW_STEP_PER_MINUTE, app_error: APP_ERROR_PER_MINUTE,
      mcp_consent: MCP_CONSENT_PER_MINUTE, http_5xx: PER_MINUTE - limited,
    });
  } finally {
    mock.timers.reset();
  }
});

test("scrub removes a link's or a path's query, a bare / included, and keeps the address", () => {
  assert.equal(scrub("GET /?code=abc123&state=xyz failed"), "GET /?[query removed] failed");
  assert.equal(scrub("at https://bots.camelai.com/new?idea=secret (main.js)"), "at https://bots.camelai.com/new?[query removed] (main.js)");
  assert.equal(scrub("fetch /api/bots/b1/add?request=r1 failed"), "fetch /api/bots/b1/add?[query removed] failed");
  // Not a question in words.
  assert.equal(scrub("and/or? who knows"), "and/or? who knows");
});

test("clip and scrub keep whole emoji and leave the ASCII limit as it was", () => {
  for (const cut of [clip, scrub]) {
    const prefix = "a".repeat(199);
    const emoji = cut(prefix + "😀tail", 200);
    assert.equal(emoji, prefix + "…");
    assert.ok(emoji.isWellFormed());
    assert.equal(JSON.parse(JSON.stringify(emoji)), emoji);
    assert.equal(cut(prefix + "😀tail", 201), prefix + "😀…");
    assert.equal(cut(prefix + "👨‍👩‍👧tail", 203), prefix + "…");
    assert.equal(cut(prefix + "🇺🇸tail", 201), prefix + "…");
    assert.equal(cut(prefix + "btail", 200), prefix + "b…");
    assert.equal(cut(prefix + "b", 200), prefix + "b");
  }
});

test("clip and scrub replace lone surrogates", () => {
  for (const cut of [clip, scrub]) {
    const text = cut("a\ud83db\udc00");
    assert.equal(text, "a\ufffdb\ufffd");
    assert.ok(text.isWellFormed());
    assert.equal(JSON.parse(JSON.stringify(text)), text);
  }
});

test("scrub keeps the pre-cut whole when redaction shortens the text", () => {
  const text = scrub(`Bearer ${"x".repeat(703)} 😀tail`, 200);
  assert.equal(text, "Bearer [removed]");
  assert.ok(text.isWellFormed());
});
