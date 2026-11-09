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
  await event(fast, () => fast.exec("create table t (id integer primary key)"));

  // A stall is all or nothing: the two bots on one worker, the other bot's first operation queues behind the statement;
  // SQLite on the main thread, no timer runs until it returns. Either way nothing happens until the statement ends. So
  // the test counts what finished before it ended, never how fast: on a busy two-core CI runner, timing bounds (the
  // longest gap between the other bot's events, its pace against a baseline, a timer's lag) failed with nothing stalled.
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 5);
  try {
    await slow.beginEvent();
    const started = performance.now();
    const ticksAtStart = ticks;
    let ended: number | undefined, ticksMeanwhile = 0;
    const running = slow.query(forever, []).then(() => assert.fail("the statement should time out"), (error: Error) => error)
      .finally(() => { ended = performance.now(); ticksMeanwhile = ticks - ticksAtStart; });
    let finished = 0;
    while (ended === undefined) {
      await event(fast, () => fast.exec("insert into t default values"));
      if (ended === undefined) finished++;
    }
    const error = await running;
    slow.abortEvent();
    assert.ok(error instanceof StatementTimeout, String(error));
    // The statement held its worker for its whole deadline (1 s by default)...
    const ran = ended - started;
    assert.ok(ran >= 900, `the slow statement ran ${ran.toFixed(0)} ms`);
    // ...while the other bot's events finished and the main thread's timers ran. A stall lets none through, so a few prove
    // there was none. Locally: ~500-2000 events and ~180 ticks; on two loaded cores, at least 75 events and 100 ticks.
    assert.ok(finished >= 3, `only ${finished} events of the other bot finished while the statement ran`);
    assert.ok(ticksMeanwhile >= 3, `a 5 ms main-thread timer ran only ${ticksMeanwhile} times while the statement ran`);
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

test("a bot that keeps hitting the statement deadline moves to a worker of its own, at most two of them", async () => {
  const { node } = await testCluster({ workers: { size: 1, dedicated: 2 }, limits: { statementMs: 30 } });
  const a = await node("http://a");
  const bots = await Promise.all(["noisy1", "noisy2", "noisy3", "quiet"].map(bot => a.store.open(bot)));
  const [noisy1, noisy2, noisy3, quiet] = bots;
  for (const db of bots) await event(db, () => db.exec("create table t (id integer primary key, v text)"));
  assert.deepEqual(bots.map(db => db.worker), [0, 0, 0, 0]);

  const metrics: Array<Record<string, unknown>> = [];
  const logs = console.log;
  console.log = (line: string) => { try { metrics.push(JSON.parse(line)); } catch { logs(line); } };
  /** An event with one write and one statement that runs to its deadline. */
  const timeOut = (db: typeof noisy1) => event(db, async () => {
    await db.exec("insert into t (v) values ('kept')");
    await assert.rejects(db.query(forever, []), StatementTimeout);
  });
  try {
    for (const db of [noisy1, noisy2, noisy3]) for (let index = 0; index < 2; index++) await timeOut(db);
    // Two timeouts are not enough.
    await event(noisy1, () => noisy1.exec("insert into t (v) values ('kept')"));
    assert.equal(noisy1.worker, 0);
    for (const db of [noisy1, noisy2, noisy3]) await timeOut(db);
    // The third moves each at its next event, while there is a worker for it: the third noisy bot finds none.
    for (const db of [noisy1, noisy2, noisy3]) await event(db, () => db.exec("insert into t (v) values ('after')"));
    assert.deepEqual(bots.map(db => db.worker), [1, 2, 0, 0]);
    assert.deepEqual(metrics.map(({ name, bot, from, to, timeouts }) => ({ name, bot, from, to, timeouts })), [
      { name: "bot_isolated", bot: "noisy1", from: 0, to: 1, timeouts: 3 },
      { name: "bot_isolated", bot: "noisy2", from: 0, to: 2, timeouts: 3 },
      { name: "bot_isolation_full", bot: "noisy3", from: undefined, to: undefined, timeouts: 3 },
    ]);
    // Moved with its data: restored from the log on the new worker.
    await event(noisy1, async () => assert.deepEqual(await noisy1.query("select count(*) as n from t", []), [{ n: 5 }]));

    // When a bot with a worker of its own leaves, its worker is free for the next noisy one.
    await a.store.release("noisy1");
    for (let index = 0; index < 3; index++) await timeOut(noisy3);
    await event(noisy3, () => noisy3.exec("insert into t (v) values ('after')"));
    assert.equal(noisy3.worker, 1);
    await event(noisy3, async () => assert.deepEqual(await noisy3.query("select count(*) as n from t", []), [{ n: 8 }]));
    // The quiet bot keeps the shared worker to itself.
    assert.equal(quiet.worker, 0);
  } finally { console.log = logs; }
});

test("server stores share their bot's worker and noisy-worker allowance", async () => {
  const { node } = await testCluster({ workers: { size: 2, dedicated: 1 }, limits: { statementMs: 10 } });
  const a = await node("http://a");
  const stores = await Promise.all(["bot", "bot--g123", "bot--g456"].map(id => a.store.open(id)));
  assert.equal(new Set(stores.map(store => store.worker)).size, 1);
  for (const store of stores) await event(store, () => assert.rejects(store.query(forever), StatementTimeout));
  for (const store of stores) await event(store, () => store.query("select 1"));
  assert.deepEqual(stores.map(store => store.worker), [2, 2, 2]);
});
