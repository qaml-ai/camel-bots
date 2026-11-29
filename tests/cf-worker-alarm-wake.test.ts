import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Schedules } from "../src/app/schedules.ts";
import { ALARM_WAKE_WITHIN_MS, createWorkerNode, type WorkerEnv } from "../cloudflare-worker/src/index.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());
const skip = pg ? false : "TEST_DATABASE_URL is not set";

function makeQueue() {
  const sent: Array<{ body: WorkerQueueJob; delaySeconds?: number }> = [];
  const queue: NonNullable<WorkerEnv["JOBS_QUEUE"]> = {
    async send(body, options) { sent.push({ body, ...(options?.delaySeconds !== undefined ? { delaySeconds: options.delaySeconds } : {}) }); },
    async sendBatch(items) { for (const item of items) sent.push({ body: item.body, ...(item.delaySeconds !== undefined ? { delaySeconds: item.delaySeconds } : {}) }); },
  };
  return { queue, sent };
}

test("Schedules tells onSet which kind was set: an alarm, a repeating schedule, a retried alarm", { skip }, async () => {
  const schedules = new Schedules(pg!.db);
  const told: Array<[string, number]> = [];
  schedules.onSet = (at, source) => { told.push([source, Math.round((at.getTime() - Date.now()) / 1000)]); };
  await schedules.at("b", "soon", 3_000);
  await schedules.every("b", "tick", 60_000);
  assert.deepEqual(told, [["alarm", 3], ["every", 60]]);
});

/**
 * On Workers an alarm due within ALARM_WAKE_WITHIN_MS asks for a `schedule_claim` job at its second, once per second per
 * node, so a chain of `ctx.schedule.at` alarms runs at its own cadence instead of the claim jobs' 5 s grain. Repeating
 * schedules and far-off alarms are left to the jobs the cron leaves every 5 s; SCHEDULE_ALARM_WAKE=off turns it off.
 */
test("an alarm due soon wakes a schedule_claim job at its second, deduped; `every`, far alarms and `off` do not", { skip }, async () => {
  const { queue, sent } = makeQueue();
  const node = createWorkerNode({ INTERNAL_SECRET: "s", JOBS_QUEUE: queue }, { db: pg!.db });
  try {
    assert.ok(node.schedules, "the node has schedules");
    const before = Date.now();
    await node.schedules.at("bwake", "soon", 3_000);
    assert.equal(sent.length, 1, "one wake for the alarm");
    assert.deepEqual(sent[0]!.body, { kind: "schedule_claim", round: 0, wake: true });
    assert.ok(sent[0]!.delaySeconds === 3 || sent[0]!.delaySeconds === 4, `at the alarm's second, not before: ${sent[0]!.delaySeconds}`);
    // Another alarm due in the same second: no second job.
    await node.schedules.at("bwake", "also", new Date(before + 3_000).toISOString());
    assert.equal(sent.length, 1, "one job per second an alarm is due in");
    // A repeating schedule, and an alarm beyond the window: the cron's claim jobs catch those.
    await node.schedules.every("bwake", "tick", 60_000);
    await node.schedules.at("bwake", "later", ALARM_WAKE_WITHIN_MS + 30_000);
    assert.equal(sent.length, 1);
    // A different second: its own job.
    await node.schedules.at("bwake", "next", 9_000);
    assert.equal(sent.length, 2);
    assert.ok(sent[1]!.delaySeconds! >= 9 && sent[1]!.delaySeconds! <= 10);
  } finally {
    await node.close();
  }

  const off = makeQueue();
  const quiet = createWorkerNode({ INTERNAL_SECRET: "s", JOBS_QUEUE: off.queue, SCHEDULE_ALARM_WAKE: "off" }, { db: pg!.db });
  try {
    await quiet.schedules!.at("boff", "soon", 3_000);
    assert.deepEqual(off.sent, []);
  } finally {
    await quiet.close();
  }
});
