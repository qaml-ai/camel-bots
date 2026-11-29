import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import type { BotEvent, ScheduleEvent } from "../src/types.ts";
import type { Schedules, SkippedTicks } from "../src/app/schedules.ts";
import {
  SCHEDULE_BATCH_CONCURRENCY,
  SCHEDULE_CLAIMERS,
  SCHEDULE_CLAIM_ROWS,
  SCHEDULE_PACK_SIZE,
  claimScheduleWave,
  handleWorkerQueue,
  runWorkerScheduled,
  scheduleDispatchItem,
  type WorkerEnv,
} from "../cloudflare-worker/src/index.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";

const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);

function makeMockDb(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number }): Db {
  const exec = async (sql: string, params?: unknown[]) => {
    const res = handler(sql, params);
    return { rows: res.rows, rowCount: res.rowCount ?? res.rows.length };
  };
  return { query: exec, async connect() { return { query: exec, release() {} }; }, async end() {} } as unknown as Db;
}

function makeQueue() {
  const sent: WorkerQueueJob[] = [];
  const queue: NonNullable<WorkerEnv["JOBS_QUEUE"]> = {
    async send(body) { sent.push(body); },
    async sendBatch(items) { for (const item of items) sent.push(item.body); },
  };
  return { queue, sent };
}

const scheduleEvent = (n: number, scheduledAt = NOW - 1_000): ScheduleEvent => ({
  kind: "schedule", bot: `bot-${n}`, name: "tick", guild: null, channel: null, user: null, at: NOW, firedAt: NOW, scheduledAt,
});

/** The events a queue holds, flattening packed messages; each message's item count. */
function packed(sent: WorkerQueueJob[]) {
  const sizes: number[] = [];
  const events: BotEvent[] = [];
  for (const job of sent) {
    if (job.kind === "schedule_batch") { sizes.push(job.items.length); for (const item of job.items) events.push(...item.events); }
    else if (job.kind === "schedule") { sizes.push(1); events.push(...job.events); }
  }
  return { sizes, events };
}

const dueRow = (n: number, nextAt: Date, intervalMs = 60_000) => ({
  bot: `bot-${n}`, name: "tick", source: "dynamic", cron: null, interval_ms: intervalMs, next_at: nextAt, data: null,
  guild: null, guild_key: "", scope: "bot", fire_at: null, attempts: 0, taken_at: null, app_status: null, paused: false,
});

describe("schedule waves on Workers", () => {
  it("claimScheduleWave claims with SCHEDULE_CLAIMERS at once, packs SCHEDULE_PACK_SIZE a message, and records the skips once", async () => {
    const { queue, sent } = makeQueue();
    let inFlight = 0, maxInFlight = 0, claims = 0, n = 0;
    const recorded: Array<{ skipped: SkippedTicks; node: string | null }> = [];
    const schedules = {
      async claimDue(limit: number, skipped?: SkippedTicks) {
        assert.equal(limit, SCHEDULE_CLAIM_ROWS);
        assert.ok(skipped, "the loop's accumulator is passed to every claim");
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        claims++;
        // Three full claims, then nothing; the first claim passes over two ticks of one schedule.
        if (claims > 3) return [];
        if (claims === 1) { skipped!.ticks += 2; skipped!.schedules += 1; skipped!.sample.push({ bot: "bot-0", name: "tick", guild: null, skipped: 2, lateMs: 150_000 }); }
        return Array.from({ length: limit }, () => scheduleEvent(n++));
      },
      async recordSkipped(skipped: SkippedTicks, node: string | null) { recorded.push({ skipped, node }); },
    } as unknown as Schedules;

    const logged: string[] = [];
    const log = console.log;
    console.log = (line: unknown) => { logged.push(String(line)); };
    let wave;
    try {
      wave = await claimScheduleWave(schedules, queue, { maxItems: 1500, budgetMs: 10_000, claimer: "cf-worker-cron" });
    } finally {
      console.log = log;
    }
    assert.equal(wave.claimed, 3 * SCHEDULE_CLAIM_ROWS);
    assert.equal(wave.skipped.ticks, 2);
    assert.equal(wave.stopped, "empty");
    assert.ok(wave.claims >= 5 && wave.claims <= 3 + 2 * SCHEDULE_CLAIMERS, `claims ${wave.claims}: three full, then the claimers find nothing`);
    // One line per wave says what a minute's claiming did, where the cron's summary covers only its own wave.
    const waveLines = logged.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } }).filter((line) => line?.type === "cf_worker_schedule_claim_wave");
    assert.equal(waveLines.length, 1);
    assert.deepEqual({ claimer: waveLines[0]!.claimer, claimed: waveLines[0]!.claimed, claims: waveLines[0]!.claims, stopped: waveLines[0]!.stopped, skipped: waveLines[0]!.skipped }, { claimer: "cf-worker-cron", claimed: 300, claims: wave.claims, stopped: "empty", skipped: 2 });
    assert.equal(typeof waveLines[0]!.ms, "number");
    assert.equal(maxInFlight, SCHEDULE_CLAIMERS, "claims run at once, bounded");
    const { sizes, events } = packed(sent);
    assert.equal(events.length, 3 * SCHEDULE_CLAIM_ROWS);
    assert.equal(Math.max(...sizes), SCHEDULE_PACK_SIZE);
    assert.ok(sizes.filter((size) => size === SCHEDULE_PACK_SIZE).length >= 3 * Math.floor(SCHEDULE_CLAIM_ROWS / SCHEDULE_PACK_SIZE));
    assert.equal(new Set(events.map((event) => event.bot)).size, 3 * SCHEDULE_CLAIM_ROWS, "each claimed event is enqueued once");
    // Once per loop, with the claimer's name, not once per claim.
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.node, "cf-worker-cron");
    assert.equal(recorded[0]!.skipped.ticks, 2);
  });

  it("claimScheduleWave stops at the item cap and at the budget", async () => {
    const { queue } = makeQueue();
    let claims = 0;
    const schedules = {
      async claimDue(limit: number) { claims++; return Array.from({ length: limit }, (_, i) => scheduleEvent(i)); },
      async recordSkipped() {},
    } as unknown as Schedules;
    const capped = await claimScheduleWave(schedules, queue, { maxItems: 250, budgetMs: 10_000, claimer: "t" });
    // Two claimers each take a batch before the cap is seen: at most the cap plus one batch per claimer.
    assert.ok(capped.claimed >= 250 && capped.claimed <= 250 + SCHEDULE_CLAIMERS * SCHEDULE_CLAIM_ROWS, `claimed ${capped.claimed}`);
    assert.equal(capped.stopped, "cap");
    claims = 0;
    const slow = {
      async claimDue(limit: number) { claims++; await new Promise((resolve) => setTimeout(resolve, 30)); return Array.from({ length: limit }, (_, i) => scheduleEvent(i)); },
      async recordSkipped() {},
    } as unknown as Schedules;
    const budgeted = await claimScheduleWave(slow, queue, { maxItems: 100_000, budgetMs: 50, claimer: "t" });
    assert.ok(claims <= 2 * SCHEDULE_CLAIMERS, `claims ${claims}`);
    assert.equal(budgeted.stopped, "budget");
    assert.equal(budgeted.claims, claims);
    assert.ok(budgeted.claimed <= 2 * SCHEDULE_CLAIMERS * SCHEDULE_CLAIM_ROWS);
  });

  it("scheduleDispatchItem keys a schedule by its time and an alarm by its claim", () => {
    const tick = scheduleDispatchItem(scheduleEvent(1, 1_700_000_000_000));
    assert.equal(tick.key, "schedule:bot-1:tick::1700000000000");
    assert.equal((tick.events[0] as { delivery?: string }).delivery, tick.key);
    const alarm = scheduleDispatchItem({ ...scheduleEvent(2), once: true, claim: "c1", guild: "9" });
    assert.equal(alarm.key, "alarm:bot-2:tick:9:c1");
  });

  it("the cron's wave packs SCHEDULE_PACK_SIZE a message and counts the ticks its claims skipped", async () => {
    const { queue, sent } = makeQueue();
    let claimed = false;
    const opsEvents: unknown[][] = [];
    // `claimDue` moves schedules on from the clock, so the rows are late by the clock, not by the cron's `now`.
    const late = new Date(Date.now() - 150_000);
    const db = makeMockDb((sql, params) => {
      if (sql.includes("from bot_schedules")) {
        if (claimed) return { rows: [] };
        claimed = true;
        // Nine due schedules; the first is 150 s late on a 60 s interval (two ticks passed over), the rest 1 s late.
        return { rows: [dueRow(0, late), ...Array.from({ length: 8 }, (_, i) => dueRow(i + 1, new Date(Date.now() - 1_000)))] };
      }
      if (sql.includes("insert into ops_events")) { opsEvents.push(params ?? []); return { rows: [{ id: 1, at: new Date(NOW) }], rowCount: 1 }; }
      if (sql.includes("update bot_schedules")) return { rows: [], rowCount: 9 };
      return { rows: [] };
    });
    const env: WorkerEnv = { INTERNAL_SECRET: "s", JOBS_QUEUE: queue };
    const summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: NOW }, env, undefined, { db, now: () => NOW });
    assert.deepEqual(summary.errors, []);
    assert.equal(summary.schedulesTriggered, 9);
    assert.equal(summary.schedulesSkipped, 2);
    const { sizes, events } = packed(sent);
    assert.deepEqual(sizes.sort((a, b) => b - a), [SCHEDULE_PACK_SIZE, 1]);
    assert.equal(events.length, 9);
    assert.equal((events[0] as ScheduleEvent).scheduledAt, late.getTime(), "the event carries the time it was due");
    const skippedEvent = opsEvents.find((params) => params[0] === "schedule_ticks_skipped");
    assert.ok(skippedEvent, "the skipped ticks are an ops event");
    assert.deepEqual(JSON.parse(String(skippedEvent![2])).ticks ?? (skippedEvent![2] as { ticks: number }).ticks, 2);
    assert.equal(skippedEvent![3], "cf-worker-cron");
  });

  it("a schedule_claim job runs the same wave, named by its round", async () => {
    const { queue, sent } = makeQueue();
    let claimed = false;
    const opsEvents: unknown[][] = [];
    const db = makeMockDb((sql, params) => {
      if (sql.includes("from bot_schedules")) {
        if (claimed) return { rows: [] };
        claimed = true;
        return { rows: [dueRow(0, new Date(Date.now() - 150_000))] };
      }
      if (sql.includes("insert into ops_events")) { opsEvents.push(params ?? []); return { rows: [{ id: 1, at: new Date(NOW) }], rowCount: 1 }; }
      if (sql.includes("update bot_schedules")) return { rows: [], rowCount: 1 };
      return { rows: [] };
    });
    const env: WorkerEnv = { INTERNAL_SECRET: "s", JOBS_QUEUE: queue };
    const acked: string[] = [];
    const result = await handleWorkerQueue(
      { queue: "camel-bots-jobs", messages: [{ id: "c1", timestamp: new Date(NOW), body: { kind: "schedule_claim", round: 7 }, attempts: 1, ack: () => acked.push("c1"), retry: () => {} }], ackAll() {}, retryAll() {} },
      env, undefined, { db, now: () => NOW },
    );
    assert.deepEqual(result.errors, []);
    assert.deepEqual(acked, ["c1"]);
    assert.equal(packed(sent).events.length, 1);
    assert.equal(opsEvents.find((params) => params[0] === "schedule_ticks_skipped")?.[3], "cf-worker-claim-7");
  });

  it("a packed message's items run at once, SCHEDULE_BATCH_CONCURRENCY at most, and a failed one is re-enqueued alone", async () => {
    const { queue, sent } = makeQueue();
    const db = makeMockDb((sql) => {
      if (sql.includes("insert into event_inbox") || sql.includes("update event_inbox")) return { rows: [], rowCount: 1 };
      return { rows: [] };
    });
    const env: WorkerEnv = { INTERNAL_SECRET: "s", JOBS_QUEUE: queue };
    const items = Array.from({ length: 10 }, (_, i) => scheduleDispatchItem(scheduleEvent(i)));
    let inFlight = 0, maxInFlight = 0;
    const ran: string[] = [];
    const acked: string[] = [];
    const retried: string[] = [];
    const result = await handleWorkerQueue(
      {
        queue: "camel-bots-jobs",
        messages: [{ id: "b1", timestamp: new Date(NOW), body: { kind: "schedule_batch", items }, attempts: 1, ack: () => acked.push("b1"), retry: () => retried.push("b1") }],
        ackAll() {},
        retryAll() {},
      },
      env,
      undefined,
      {
        db,
        onDispatchEvent: async (event) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          // Every item waits a while, so a sequential run would show inFlight 1 throughout.
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight--;
          ran.push(event.bot);
          if (event.bot === "bot-3") throw new Error("bot-3 is down");
        },
      },
    );
    assert.equal(maxInFlight, SCHEDULE_BATCH_CONCURRENCY, `items ran ${maxInFlight} at once`);
    assert.equal(ran.length, 10, "every item ran once");
    assert.deepEqual(acked, ["b1"]);
    assert.deepEqual(retried, []);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!, /schedule_batch\(schedule:bot-3:tick::\d+\): bot-3 is down/);
    // Only the failed item goes back, by itself, so the nine that ran never run again.
    assert.deepEqual(sent.map((job) => job.kind), ["schedule"]);
    assert.equal((sent[0] as { key: string }).key, items[3]!.key);
  });
});
