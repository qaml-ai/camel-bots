// Test channels' daily counts: one upsert, with no wait or failure passed to the caller.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import { TestServerCounts, forgetTestServerBot } from "../src/app/test-server-counts.ts";
import { testDatabase } from "./storage-helpers.ts";

test("test-server counts add by UTC day, kind, actor, owner and bot", async () => {
  const db = (await testDatabase()).pool();
  const counts = new TestServerCounts(db);
  counts.add("run_copy_auto", { owner: "ana", bot: "welcome", actor: "person" });
  counts.add("run_copy_auto", { owner: "ana", bot: "welcome", actor: "person" });
  counts.add("run_copy_auto", { owner: "ana", bot: "welcome", actor: "builder" });
  counts.add("run_copy_auto", { owner: "ana", bot: "roles", actor: "person" });
  counts.add("run_copy_auto", { owner: "ben", bot: "welcome", actor: "person" });
  counts.add("picker_opened", { owner: "ana", bot: "welcome" });
  await counts.settled();
  const { rows } = await db.query(`select day = (now() at time zone 'utc')::date as today, kind, actor, owner, bot, n::int as n
    from test_server_counts order by kind, actor, owner, bot`);
  assert.deepEqual(rows, [
    { today: true, kind: "picker_opened", actor: "", owner: "ana", bot: "welcome", n: 1 },
    { today: true, kind: "run_copy_auto", actor: "builder", owner: "ana", bot: "welcome", n: 1 },
    { today: true, kind: "run_copy_auto", actor: "person", owner: "ana", bot: "roles", n: 1 },
    { today: true, kind: "run_copy_auto", actor: "person", owner: "ana", bot: "welcome", n: 2 },
    { today: true, kind: "run_copy_auto", actor: "person", owner: "ben", bot: "welcome", n: 1 },
  ]);
});

test("failed test-server counts log and never throw or reject, even a synchronous db failure", async t => {
  const logged = t.mock.method(console, "error", () => {});
  for (const query of [() => { throw new Error("db stopped"); }, async () => { throw new Error("db stopped"); }, async () => { throw null; }]) {
    const counts = new TestServerCounts({ query } as Pick<Db, "query">);
    assert.doesNotThrow(() => counts.add("picker_opened", { owner: "ana", bot: "welcome" }));
    await assert.doesNotReject(counts.settled());
  }
  assert.deepEqual(logged.mock.calls.map(call => JSON.parse(call.arguments[0])), [
    { type: "test_server_count_failed", kind: "picker_opened", error: "db stopped" },
    { type: "test_server_count_failed", kind: "picker_opened", error: "db stopped" },
    { type: "test_server_count_failed", kind: "picker_opened", error: "null" },
  ]);
});

test("settled waits for every pending test-server count", async () => {
  const pending = () => {
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>(done => { resolve = done; });
    return { promise, resolve };
  };
  const first = pending(), second = pending();
  const writes = [first, second];
  const counts = new TestServerCounts({ query: () => writes.shift()!.promise } as unknown as Pick<Db, "query">);
  counts.add("picker_opened", { owner: "ana", bot: "welcome" });
  counts.add("picker_opened", { owner: "ben", bot: "welcome" });
  let settled = false;
  const done = counts.settled().then(() => { settled = true; });
  first.resolve({ rows: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  second.resolve({ rows: [] });
  await done;
  assert.equal(settled, true);
  await counts.settled();
});

test("a deleted bot's counts stay, with a random bot id and no owner, its rows for a day, kind and actor added together", async () => {
  const db = (await testDatabase()).pool();
  await db.query(`insert into test_server_counts (day, kind, actor, owner, bot, n) values
    ('2026-11-01', 'run_copy_auto', 'person', 'ana', 'welcome', 3), ('2026-11-01', 'run_copy_auto', 'person', 'old-owner', 'welcome', 2),
    ('2026-11-02', 'card_shown', '', 'ana', 'welcome', 1), ('2026-11-01', 'run_copy_auto', 'person', 'ana', 'roles', 4)`);
  await forgetTestServerBot(db, "welcome");
  const { rows } = await db.query(`select day::text as day, kind, actor, owner, bot, n::int as n from test_server_counts order by bot, day, kind`);
  const gone = rows.filter(row => row.bot !== "roles");
  assert.equal(new Set(gone.map(row => row.bot)).size, 1);
  assert.match(gone[0].bot, /^gone_[0-9a-f]{16}$/);
  assert.deepEqual(gone.map(({ bot: _bot, ...row }) => row), [
    { day: "2026-11-01", kind: "run_copy_auto", actor: "person", owner: "", n: 5 },
    { day: "2026-11-02", kind: "card_shown", actor: "", owner: "", n: 1 },
  ]);
  assert.deepEqual(rows.filter(row => row.bot === "roles"), [{ day: "2026-11-01", kind: "run_copy_auto", actor: "person", owner: "ana", bot: "roles", n: 4 }]);
});
