// Service-level metrics (src/ops/metrics.ts, docs/operations/slos.md) and the capacity watcher's readings
// (src/ops/capacity.ts): what each EMF line publishes, which outcomes count against the platform, and how the
// capacity table is read.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { capacityTargets, classMemoryMiB, databaseClasses, discordReadings, readCloudWatch } from "../src/ops/capacity.ts";
import {
  INTERACTION_DEADLINE_MS, SLOW_EVENT_MS, eventResult, metricLine, recordBotEvent, recordCapacity, recordInteraction, recordSmoke, recordTurnEnd, recordTurnStart,
  recordUnknownWebhook, recordWatcherRound, setMetricSink,
} from "../src/ops/metrics.ts";

let lines: any[] = [];
const capture = () => { lines = []; setMetricSink(line => lines.push(JSON.parse(line))); };
afterEach(() => setMetricSink(null));

/** A line's metrics by name, and the dimension sets each is published under. */
const published = (line: any) => Object.fromEntries(line._aws.CloudWatchMetrics.flatMap((directive: any) =>
  directive.Metrics.map((metric: any) => [metric.Name, { value: line[metric.Name], unit: metric.Unit, dimensions: directive.Dimensions }])));

test("an EMF line: namespace CamelBots, each directive's metrics under its dimension sets, undefined metrics left out", () => {
  const line = JSON.parse(metricLine("x", {
    dimensions: { Kind: "message" },
    directives: [{ rollups: [[], ["Kind"]], metrics: { A: 1, B: [5, "Milliseconds"], C: undefined } }, { rollups: [["Kind"]], metrics: { D: undefined } }],
    properties: { note: "p" },
  }, 1000));
  assert.deepEqual(line, {
    _aws: { Timestamp: 1000, CloudWatchMetrics: [{ Namespace: "CamelBots", Dimensions: [[], ["Kind"]], Metrics: [{ Name: "A", Unit: "Count" }, { Name: "B", Unit: "Milliseconds" }] }] },
    type: "x", note: "p", Kind: "message", A: 1, B: 5,
  });
});

test("nothing is written without a sink (METRICS unset), and a sink that throws never reaches the caller", () => {
  setMetricSink(null);
  recordUnknownWebhook();
  setMetricSink(() => { throw new Error("full"); });
  assert.doesNotThrow(() => recordUnknownWebhook());
});

test("bot events: host failures and events not run are the platform's; a bot's own failure isn't; a person's slow start is slow", () => {
  capture();
  const at = 1_000_000;
  assert.equal(eventResult({ ok: true }), "ok");
  assert.equal(eventResult({ ok: false, reason: "host" }), "host");
  assert.equal(eventResult({ ok: false, reason: "cpu" }), "code");
  assert.equal(eventResult({ ok: false, reason: "code" }), "code");
  recordBotEvent({ kind: "message", at }, "ok", at + 200, at + 900);
  recordBotEvent({ kind: "command", at }, "host", at + SLOW_EVENT_MS + 1, at + SLOW_EVENT_MS + 2);
  recordBotEvent({ kind: "schedule", at }, "code", at + SLOW_EVENT_MS * 10, at + SLOW_EVENT_MS * 10);
  recordBotEvent({ kind: "message", at }, "not_run");
  const [ok, host, code, notRun] = lines.map(published);
  assert.deepEqual([ok!.Events.value, ok!.FailedEvents.value, ok!.SlowEvents.value, ok!.EventDelayMs.value, ok!.EventHandledMs.value], [1, 0, 0, 200, 900]);
  assert.deepEqual(ok!.Events.dimensions, [[], ["Source"]]);
  assert.deepEqual(ok!.EventsBy.dimensions, [["Kind"], ["Outcome"]]);
  assert.deepEqual([host!.FailedEvents.value, host!.SlowEvents.value], [1, 1]);
  assert.deepEqual([code!.FailedEvents.value, code!.SlowEvents.value], [0, 0], "a schedule's delay isn't a person waiting");
  assert.equal(lines[2].Source, "system");
  assert.deepEqual([notRun!.FailedEvents.value, notRun!.EventDelayMs, notRun!.EventHandledMs], [1, undefined, undefined]);
});

test("interactions fail their user on a 5xx or past Discord's 3 seconds; unknown webhooks are counted", () => {
  capture();
  recordInteraction({ ageMs: 300, ackMs: 400, status: 200 });
  recordInteraction({ ageMs: 2_000, ackMs: INTERACTION_DEADLINE_MS - 2_000, status: 200 });
  recordInteraction({ ageMs: 10, ackMs: 10, status: 500 });
  recordUnknownWebhook();
  assert.deepEqual(lines.slice(0, 3).map(line => published(line).FailedInteractions.value), [0, 1, 1]);
  assert.equal(published(lines[0]).InteractionAckMs.value, 400);
  assert.equal(published(lines[3]).UnknownWebhooks.value, 1);
});

test("agent turns: refused at camelRun's limits or failing is ours; a bot's budget or its own mistakes aren't", () => {
  capture();
  for (const start of ["started", "budget", "platform_limit", "refused", "invalid", "error"] as const) recordTurnStart(start);
  assert.deepEqual(lines.map(line => [line.Outcome, published(line).FailedTurnStarts.value]),
    [["started", 0], ["budget", 0], ["platform_limit", 1], ["refused", 0], ["invalid", 0], ["error", 1]]);
  capture();
  recordTurnEnd({ phase: "done" });
  recordTurnEnd({ phase: "done", stopped: "time" });
  for (const code of ["budget", "stopped", "service", "failed"]) recordTurnEnd({ phase: "error", error: { code } });
  assert.deepEqual(lines.map(line => [line.Outcome, published(line).FailedTurnEnds.value]),
    [["done", 0], ["stopped", 0], ["error_budget", 0], ["error_stopped", 0], ["error_service", 1], ["error_failed", 1]]);
});

test("the watcher's round, smokes and capacity", () => {
  capture();
  recordWatcherRound({ critical: 2, warn: 1 });
  recordSmoke("periodic", false);
  recordCapacity([{ limit: "rds_memory_camel_bots", pct: 71.26 }]);
  assert.deepEqual([published(lines[0]).WatcherRounds.value, published(lines[0]).CriticalFaults.value, published(lines[0]).WarnFaults.value], [1, 2, 1]);
  assert.deepEqual([lines[1].Trigger, published(lines[1]).FailedSmokes.value], ["periodic", 1]);
  assert.deepEqual([lines[2].Limit, published(lines[2]).CapacityUsedPct.value, published(lines[2]).CapacityUsedPct.unit], ["rds_memory_camel_bots", 71.3, "Percent"]);
});

test("capacity targets from the environment, malformed entries skipped", () => {
  assert.deepEqual(capacityTargets({ CAPACITY_DATABASES: "camel-bots, camelai-agent-runtime-control, x:y", CAPACITY_SERVICES: "camel-bots/camel-bots,camel-bots/camel-bots-gateway,nope" }), {
    databases: ["camel-bots", "camelai-agent-runtime-control"],
    services: [{ cluster: "camel-bots", service: "camel-bots" }, { cluster: "camel-bots", service: "camel-bots-gateway" }],
  });
  assert.deepEqual(capacityTargets({}), { databases: [], services: [] });
});

test("CloudWatch readings: one GetMetricData call; memory from FreeableMemory and the class's memory; no datapoint, no reading", async () => {
  const sent: any[] = [];
  const client = {
    send: async (command: any) => {
      sent.push(command.input);
      return { MetricDataResults: [
        { Id: "db_mem_0", Values: [1024 * 1024 * 1024] },
        { Id: "db_cpu_0", Values: [42.04] },
        { Id: "svc_cpu_0", Values: [] },
        { Id: "svc_mem_0", Values: [88] },
      ] };
    },
  } as any;
  const readings = await readCloudWatch({ databases: ["camel-bots", "unknown-class"], services: [{ cluster: "c", service: "camel-bots-gateway" }] },
    new Map([["camel-bots", "db.t4g.medium"], ["unknown-class", "db.x2iedn.large"]]), client, new Date("2026-10-17T12:00:00Z"));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].MetricDataQueries.map((query: any) => [query.Id, query.MetricStat.Metric.MetricName, query.MetricStat.Stat]),
    [["db_mem_0", "FreeableMemory", "Minimum"], ["db_cpu_0", "CPUUtilization", "Average"], ["db_cpu_1", "CPUUtilization", "Average"], ["svc_cpu_0", "CPUUtilization", "Average"], ["svc_mem_0", "MemoryUtilization", "Maximum"]],
    "a class with no known memory: its CPU only");
  assert.deepEqual(readings.map(reading => [reading.limit, reading.used, reading.max, reading.share]), [
    ["rds_memory_camel_bots", 3072, 4096, 0.75],
    ["rds_cpu_camel_bots", 42, 100, 0.42],
    ["ecs_memory_camel_bots_gateway", 88, 100, 0.88],
  ]);
  assert.deepEqual(await readCloudWatch({ databases: [], services: [] }, new Map(), client), []);
  assert.equal(sent.length, 1, "nothing to read: no call");
});

test("RDS classes' memory, and each database's class in one call", async () => {
  assert.deepEqual(["db.t4g.small", "db.t4g.large", "db.t3.medium", "db.m7g.xlarge", "db.r6g.2xlarge", "db.serverless", "db.x2g.large"].map(classMemoryMiB),
    [2048, 8192, 4096, 16384, 65536, null, null]);
  const sent: any[] = [];
  const client = { send: async (command: any) => { sent.push(command.input); return { DBInstances: [{ DBInstanceIdentifier: "camel-bots", DBInstanceClass: "db.t4g.large" }] }; } } as any;
  assert.deepEqual([...await databaseClasses(["camel-bots", "gone"], client)], [["camel-bots", "db.t4g.large"]]);
  assert.deepEqual(sent, [{ Filters: [{ Name: "db-instance-id", Values: ["camel-bots", "gone"] }] }]);
  assert.deepEqual([...await databaseClasses([], client)], []);
  assert.equal(sent.length, 1);
});

test("Discord's gateway: identifies used today, and guilds against the shards' room", () => {
  assert.deepEqual(discordReadings({ shards: 1, session_start_limit: { total: 1000, remaining: 900 } }, 120).map(reading => [reading.limit, reading.used, reading.max, reading.share]), [
    ["discord_identifies", 100, 1000, 0.1],
    ["discord_shard_guilds", 120, 2500, 0.048],
  ]);
  assert.deepEqual(discordReadings({ shards: 1, session_start_limit: { total: 1000, remaining: 1000 } }, null).map(reading => reading.limit), ["discord_identifies"]);
});
