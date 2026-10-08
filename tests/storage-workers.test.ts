import { test } from "node:test";
import assert from "node:assert/strict";
import { StatementTimeout } from "../src/storage/index.ts";
import { event, testCluster } from "./storage-helpers.ts";

const forever = "with recursive c(x) as (select 1 union all select x + 1 from c) select count(*) from c";

test("a bot's slow statement stalls neither the main thread nor a bot on another SQLite worker", async () => {
  const { node } = await testCluster({ workers: 2 });
  const a = await node("http://a");
  const slow = await a.store.open("slow");
  const fast = await a.store.open("fast");
  assert.notEqual(slow.worker, fast.worker);
  await event(slow, () => slow.exec("create table t (id integer primary key)"));
  await event(fast, () => fast.exec("create table t (id integer primary key, at real)"));

  // How late the main thread runs a 5 ms timer while the slow statement runs.
  let lag = 0, expected = performance.now() + 5;
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - expected);
    expected = now + 5;
  }, 5);
  try {
    await slow.beginEvent();
    const started = performance.now();
    const running = slow.query(forever, []).then(() => assert.fail("the statement should time out"), (error: Error) => error);
    let done = false;
    void running.then(() => { done = true; });
    const latencies: number[] = [];
    while (!done) {
      const before = performance.now();
      await event(fast, () => fast.exec("insert into t (at) values (?)", [before]));
      latencies.push(performance.now() - before);
    }
    const error = await running;
    slow.abortEvent();
    const ran = performance.now() - started;
    assert.ok(error instanceof StatementTimeout, String(error));
    // The statement held its worker for its whole deadline (1 s by default)...
    assert.ok(ran >= 900, `the slow statement ran ${ran.toFixed(0)} ms`);
    // ...while the other bot's events went on, and the main thread's timers stayed on time.
    latencies.sort((x, y) => x - y);
    const median = latencies[Math.floor(latencies.length / 2)], worst = latencies.at(-1)!;
    // Locally: ~2000 events, median ~0.5 ms, worst under 10 ms, timers under 2 ms late. A stall would cost the whole second;
    // the bounds leave room for a busy CI runner (two cores, other test files running, the slow statement spinning one).
    assert.ok(latencies.length >= 20, `only ${latencies.length} events of the other bot ran meanwhile`);
    assert.ok(median < 10, `the other bot's median event took ${median.toFixed(1)} ms`);
    assert.ok(worst < 250, `the other bot's slowest event took ${worst.toFixed(1)} ms`);
    assert.ok(lag < 100, `a main-thread timer ran ${lag.toFixed(1)} ms late`);
  } finally { clearInterval(timer); }
});

test("a SQLite worker that dies loses only its open event: the next one restores from the log", async () => {
  const { node, workers } = await testCluster({ workers: 2 });
  const a = await node("http://a");
  const db = await a.store.open("bot");
  const other = await a.store.open("other");
  await event(db, async () => {
    await db.exec("create table t (id integer primary key, v text)");
    await db.exec("insert into t (v) values ('committed')");
  });
  await event(other, () => other.exec("create table t (id integer primary key)"));

  await db.beginEvent();
  await db.exec("insert into t (v) values ('lost with the worker')");
  const errors = console.error;
  console.error = () => {};
  try { await workers.terminate(db.worker); }
  finally { console.error = errors; }
  await assert.rejects(db.exec("insert into t (v) values ('after')"), /worker stopped/);
  await assert.rejects(db.commitEvent(), /worker stopped/);

  await event(db, async () => assert.deepEqual(await db.query("select v from t", []), [{ v: "committed" }]));
  await event(db, () => db.exec("insert into t (v) values ('again')"));
  await event(db, async () => assert.deepEqual((await db.query("select v from t order by id", [])).map(row => row.v), ["committed", "again"]));
  // The bot on the other worker never noticed.
  await event(other, () => other.exec("insert into t default values"));
});
