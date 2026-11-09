import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { conversationKey, isGuestServer } from "../src/app/guest-servers.ts";

test("guest membership shares concurrent misses, expires in 30 seconds, and reads at most once per event", async t => {
  let now = 1, reads = 0, guest = true;
  t.mock.method(Date, "now", () => now);
  const db = { query: async () => { reads++; return { rowCount: guest ? 1 : 0 }; } } as unknown as pg.Pool;
  const event = {};
  assert.deepEqual(await Promise.all([isGuestServer(db, "b", "g", event), isGuestServer(db, "b", "g", {})]), [true, true]);
  assert.equal(reads, 1);
  guest = false;
  now += 30_000;
  assert.equal(await isGuestServer(db, "b", "g", event), true, "a long event keeps the bucket it started with");
  assert.equal(reads, 1);
  assert.equal(await isGuestServer(db, "b", "g", {}), false);
  assert.equal(reads, 2);
  assert.equal(await isGuestServer(db, "b", "g", {}), false, "negative answers are cached too");
  assert.equal(await isGuestServer(db, "b", null), false);
  assert.equal(reads, 2);
});

test("conversation keys: other servers' are per guild, and a bot's own keys are never rewritten", () => {
  assert.equal(conversationKey("chat"), "chat");
  assert.equal(conversationKey("g:5:chat"), "g:5:chat");
  assert.equal(conversationKey("o:chat"), "o:chat");
  assert.equal(conversationKey("chat", "123"), "g:123:chat");
  assert.notEqual(conversationKey("chat", "123"), conversationKey("chat", "456"));
});
