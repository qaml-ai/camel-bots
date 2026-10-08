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
  const insert = (at: number) => event(fast, () => fast.exec("insert into t (at) values (?)", [at]));

  // The other bot's pace with nothing else running, on this machine as it is now: the yardstick for its pace while the
  // slow statement runs, so a slow or busy runner slows both alike.
  let baseline = 0;
  const baselineStart = performance.now();
  while (performance.now() - baselineStart < 300) { await insert(performance.now()); baseline++; }
  const baselineRate = baseline / (performance.now() - baselineStart);

  // How late the main thread runs a 5 ms timer while the slow statement runs.
  let lag = 0, expected = performance.now() + 5;
  const timer = setInterval(() => {
    const now = performance.now();
    lag = Math.max(lag, now - expected);
    expected = now + 5;
  }, 5);
  try {
    await slow.beginEvent();
    lag = 0;
    expected = performance.now() + 5;
    const started = performance.now();
    const running = slow.query(forever, []).then(() => assert.fail("the statement should time out"), (error: Error) => error);
    let done = false;
    void running.then(() => { done = true; });
    // When each of the other bot's events finished.
    const finished: number[] = [];
    while (!done) {
      await insert(performance.now());
      finished.push(performance.now());
    }
    const error = await running;
    const ended = performance.now();
    slow.abortEvent();
    const ran = ended - started;
    assert.ok(error instanceof StatementTimeout, String(error));
    // The statement held its worker for its whole deadline (1 s by default)...
    assert.ok(ran >= 900, `the slow statement ran ${ran.toFixed(0)} ms`);
    // ...while the other bot kept going. A stall (the two bots on one worker, or SQLite on the main thread) stops it for
    // the whole statement: no event finishes until the statement ends. So the test asks for progress, and measures it
    // against the same bot's pace in this run, never against fixed times: one event includes the commit to Postgres
    // and three thread hops, and on a two-core CI runner (the slow statement spinning one core, other test files and
    // Postgres on the other) single events took 370 ms and the median 11 ms with nothing stalled.
    // - Throughout: the longest stretch with no event finishing, from the statement's start to its end, is under half
    //   its run.
    // - Pace: at least a quarter of the baseline's events per ms (the slow statement takes a core; a stall gives none).
    const gaps = [...finished, ended].map((at, i, all) => at - (i === 0 ? started : all[i - 1]!));
    const longest = Math.max(...gaps);
    const rate = finished.length / ran;
    // Locally: ~500-2000 events, the longest stretch under 10 ms, the pace near the baseline's, timers under 2 ms late.
    assert.ok(finished.length >= 20, `only ${finished.length} events of the other bot ran meanwhile`);
    assert.ok(longest < ran / 2, `the other bot finished no event for ${longest.toFixed(0)} ms of the statement's ${ran.toFixed(0)}`);
    assert.ok(rate >= baselineRate / 4,
      `the other bot ran ${(rate * 1000).toFixed(0)} events/s meanwhile, against ${(baselineRate * 1000).toFixed(0)}/s on its own`);
    // The main thread, likewise: a stall there holds every timer for the whole statement.
    assert.ok(lag < ran / 4, `a main-thread timer ran ${lag.toFixed(1)} ms late (the statement ran ${ran.toFixed(0)} ms)`);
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
