import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Db } from "../src/db.ts";
import { makeTouch } from "../src/journey/policy.ts";
import { signatureValid } from "../src/journey/journey.ts";
import type { QueueProducerLike, QueueSendBatchItem, RoundName, WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";
import { createWorkerNode, handleWorkerQueue, handleWorkerRequest, runWorkerScheduled, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import { roundJobs } from "../cloudflare-worker/src/worker-rounds.ts";

const minute = (m: number) => new Date(Date.UTC(2026, 10, 28, 18, m));
const journeyEnv = { BOT_JOURNEY_ENABLED: "true", BOT_JOURNEY_SALES_SECRET: `whsec_${Buffer.from("test-journey-round-secret").toString("base64")}` };

function makeMockDb(handler: (sql: string, params: unknown[]) => unknown[] = () => []): Db {
  const query = async (sql: string, params: unknown[] = []) => {
    const rows = handler(sql, params);
    return { rows, rowCount: rows.length };
  };
  return {
    query,
    async connect() { return { query, release() {} }; },
    async end() {},
  } as unknown as Db;
}

function mockQueue() {
  const items: QueueSendBatchItem<WorkerQueueJob>[] = [];
  const queue: QueueProducerLike<WorkerQueueJob> = {
    async send(body, options) { items.push({ body, ...options }); },
    async sendBatch(batch) { items.push(...batch); },
  };
  return { items, queue };
}

// Every Node startup or interval needs a Worker counterpart or a reason below. Each has one owner, so nothing runs twice.
const roundCoverage: Record<string, RoundName[]> = {
  serverProfiles: ["server_profiles", "server_profiles_backfill"], serverCommandWorker: ["server_commands"],
  twitch: ["twitch"], joined: ["guild_commands"], journeyTimer: ["journey_retry"],
};
const queueCoverage: Record<string, WorkerQueueJob["kind"]> = {
  feeds: "feeds_tick", scheduler: "schedule_claim", turns: "turns_sweep", builderDm: "builder_dm_tick",
  asks: "builder_dm_tick", erlcFeed: "erlc_tick", purchases: "purchases_reconcile", help: "help_deliver",
  managerSweep: "managers_sweep",
  // The money jobs (src/app/money-tick.ts): one tick runs them all, each under its own actor.
  rewards: "money_tick", referrals: "money_tick", creators: "money_tick", freeTier: "money_tick",
  madeWithOff: "money_tick", creditLotsTimer: "money_tick", creditV2RunsTimer: "money_tick",
  previewAlarms: "preview_alarms",
  // The ops plane (src/ops/tick.ts): the watcher's round with its self-healing round, triage's spend reset, servers.
  watcher: "ops_tick", healer: "ops_tick", triage: "ops_tick", servers: "ops_servers_refresh",
  // worker-node.ts's own jobs for these two, not rounds: one owner each, so no notice goes twice.
  ownerNotices: "owner_notices_tick", templateUpdatesSweep: "template_updates_sweep",
};
const otherCoverage: Record<string, string> = {
  inbox: "Cron sweeps pending event_inbox rows",
  shared: "GatewayWorkflow + GatewayControlDO", appGateways: "GatewayWorkflow + GatewayControlDO", sharedFeed: "GatewayWorkflow + GatewayControlDO",
  ownership: "No process-wide ownership heartbeat on Workers", nodesTimer: "No ECS node heartbeat stats on Workers",
  activityLaunch: "Read on demand; what Discord said is kept in the isolate for 10 minutes (#910)",
  prune: "The minute-0 cron runs node.ts's prune list, batched",
  previewFiles: "The minute-0 cron's preview_files prune",
  aiStatsTimer: "Each invocation flushes its counters before it closes (flushCounters)",
};
const NOT_ON_WORKERS_YET: Record<string, string> = {
  profiler: "Bot profiling is outside this change",
  categories: "Category graph updates are outside this change",
  pictureCleanup: "Page picture cleanup is outside this change",
  presenceWatch: "Refreshing the shared gateway's watched guilds is outside this change",
  smokeTimer: "The one-shot post-start smoke check is outside this change",
};

test("every Node background startup and interval is accounted for on Workers", () => {
  const source = readFileSync(new URL("../src/app/node.ts", import.meta.url), "utf8");
  const starts = [...source.matchAll(/\b(\w+)\??\.start\s*\(\s*\)/g)].map(match => match[1]);
  const timers = [...source.matchAll(/\b(\w+)\s*=\s*(?:[^;={}\n]*?\?\s*)?setInterval\s*\(/g)].map(match => match[1]);
  assert.equal(timers.length, [...source.matchAll(/\bsetInterval\s*\(/g)].length, "an interval needs a name in the ledger");
  const ledger = { ...roundCoverage, ...queueCoverage, ...otherCoverage, ...NOT_ON_WORKERS_YET };
  for (const name of [...starts, ...timers]) assert.ok(Object.hasOwn(ledger, name), `missing Worker coverage for ${name}`);

  const scheduled = new Set<RoundName>();
  for (let m = 0; m < 60; m++) {
    for (const { body } of roundJobs(minute(m), { twitch: true, journey: true })) {
      assert.ok(body.kind === "round");
      scheduled.add(body.round);
    }
  }
  const expected = Object.values(roundCoverage).flat().filter(name => name !== "guild_commands");
  assert.deepEqual(scheduled, new Set(expected));

  const worker = readFileSync(new URL("../cloudflare-worker/src/worker-node.ts", import.meta.url), "utf8");
  const cron = worker.slice(worker.indexOf("export async function runWorkerScheduled"), worker.indexOf("export interface QueueBatchSummary"));
  for (const kind of Object.values(queueCoverage)) assert.ok(cron.includes(`kind: "${kind}"`), `missing cron job ${kind}`);
  // The ledger's regexes only see .start() and setInterval, so they missed the one-shot skills sync.
  if (source.includes("syncCamelRunSkills(")) assert.ok(cron.includes("node.syncBuilderSkills"), "missing cron skills sync");
});

test("all 60 cron minutes have the expected rounds, delays and Twitch audit flag", () => {
  for (let m = 0; m < 60; m++) {
    for (const [twitch, journey] of [[false, false], [false, true], [true, false], [true, true]]) {
      const expected: Record<string, number[]> = { server_profiles: [0, 30], server_commands: [0, 30] };
      if (m === 7) expected.server_profiles_backfill = [0];
      if (twitch) expected.twitch = [0];
      if (journey) expected.journey_retry = [0];
      const actual: Record<string, number[]> = {};
      for (const { body, delaySeconds } of roundJobs(minute(m), { twitch, journey })) {
        assert.ok(body.kind === "round");
        assert.equal(body.audit, body.round === "twitch" ? m === 0 : undefined);
        (actual[body.round] ??= []).push(delaySeconds ?? 0);
      }
      assert.deepEqual(actual, expected, `minute ${m}, twitch ${twitch}, journey ${journey}`);
    }
  }
});

test("the cron sends the rounds to the slow queue, beside its own money tick, preview alarms and owner notices jobs", async () => {
  const fast = mockQueue(), slow = mockQueue(), db = makeMockDb();
  for (const m of [1, 2, 7]) {
    const now = minute(m).getTime();
    slow.items.length = 0;
    const summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: now },
      { JOBS_QUEUE: fast.queue, SLOW_QUEUE: slow.queue }, undefined, { db, now: () => now });
    assert.deepEqual(summary.errors, []);
    const jobs = slow.items.filter(item => item.body.kind === "round");
    assert.deepEqual(jobs, roundJobs(minute(m), { twitch: false }));
    const count = (kind: WorkerQueueJob["kind"]) => slow.items.filter(item => item.body.kind === kind).length;
    // The money jobs, previews' alarms and owner notices go once each, from their own jobs, never as a round too.
    assert.equal(count("money_tick"), m % 5 === 2 ? 1 : 0);
    assert.equal(count("owner_notices_tick"), m % 5 === 2 ? 1 : 0);
    assert.equal(count("preview_alarms"), 4);
  }
  assert.equal(fast.items.some(item => item.body.kind === "round"), false);
});

test("the cron sends journey_retry to the slow queue only with a configured resolver", async () => {
  const now = minute(1).getTime();
  const retry = { body: { kind: "round", round: "journey_retry" } };
  for (const [env, enabled] of [
    [journeyEnv, true],
    [{ ...journeyEnv, BOT_JOURNEY_ENABLED: "false" }, false],
    [{ BOT_JOURNEY_ENABLED: "true" }, false],
  ] as const) {
    const fast = mockQueue(), slow = mockQueue();
    const summary = await runWorkerScheduled({ cron: "* * * * *", scheduledTime: now },
      { ...env, JOBS_QUEUE: fast.queue, SLOW_QUEUE: slow.queue }, undefined, { db: makeMockDb(), now: () => now });
    assert.deepEqual(summary.errors, []);
    const retries = ({ body }: QueueSendBatchItem<WorkerQueueJob>) => body.kind === "round" && body.round === "journey_retry";
    assert.deepEqual(slow.items.filter(retries), enabled ? [retry] : []);
    assert.deepEqual(fast.items.filter(retries), []);
  }
});

test("a dispatch queue node retries a pending journey touch while holding its 60-second lease", async () => {
  const visitor = crypto.randomUUID();
  const touch = makeTouch(new URL("https://bots.camelai.com/new?gclid=test-click"), null);
  const lease = "round_lease:journey_retry";
  const steps: string[] = [];
  let token: unknown;
  const db = makeMockDb((sql, params) => {
    if (sql.includes("insert into ops_state") && params[0] === lease) {
      assert.equal(params[2], 60);
      token = params[1];
      steps.push("acquire");
      return [{ key: lease }];
    }
    if (sql.includes("select visitor_id, pending_touch")) {
      steps.push("pending");
      return [{ visitor_id: visitor, pending_touch: touch }];
    }
    if (sql.includes("delete from ops_state") && params[0] === lease) {
      assert.equal(params[1], token);
      steps.push("release");
    }
    return [];
  });
  const summary = await handleWorkerQueue({
    queue: "slow", messages: [{
      id: "journey", timestamp: minute(1), attempts: 1, body: { kind: "round", round: "journey_retry" },
      ack() { steps.push("ack"); }, retry() { assert.fail("round retried"); },
    }], ackAll() {}, retryAll() {},
  }, journeyEnv, undefined, { db, fetch: async (url, init) => {
    assert.equal(String(url), "https://camelai.com/api/marketing-attribution/resolve");
    const body = String(init?.body);
    assert.ok(signatureValid(journeyEnv.BOT_JOURNEY_SALES_SECRET, body, new Headers(init?.headers)));
    assert.equal(JSON.parse(body).attribution_id, visitor);
    steps.push("resolve");
    return Response.json({ attribution_id: visitor, first_touch: touch });
  } });
  assert.equal(summary.acked, 1);
  assert.deepEqual(steps, ["acquire", "pending", "resolve", "release", "ack"]);
});

test("queue rounds take and release their lease, and ack a busy or failed round", async () => {
  for (const outcome of ["taken", "busy", "failure"]) {
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = makeMockDb((sql, params) => {
      queries.push({ sql, params });
      if (sql.includes("insert into ops_state")) return outcome === "busy" ? [] : [{ key: params[0] }];
      if (outcome === "failure" && sql.includes("update server_command_syncs q")) throw new Error("syncs unavailable");
      return [];
    });
    let acked = 0;
    const summary = await handleWorkerQueue({
      queue: "slow", messages: [{
        id: "commands", timestamp: new Date(), body: { kind: "round", round: "server_commands" }, attempts: 1,
        ack() { acked++; }, retry() { assert.fail("round retried"); },
      }], ackAll() {}, retryAll() {},
    }, {}, undefined, { db });
    assert.equal(acked, 1);
    assert.equal(summary.acked, 1);
    assert.equal(summary.retried, 0);
    const lease = queries.find(q => q.sql.includes("insert into ops_state"));
    assert.ok(lease);
    const [key, token, seconds] = lease.params;
    assert.equal(key, "round_lease:server_commands");
    assert.equal(typeof token, "string");
    assert.equal(seconds, 60);
    const release = queries.find(q => q.sql.includes("delete from ops_state where key = $1 and value = $2"));
    assert.deepEqual(release?.params, outcome === "busy" ? undefined : [key, token]);
    assert.equal(queries.some(q => q.sql.includes("update server_command_syncs q")), outcome !== "busy");
  }
});

test("dispatch wires the round services; the money jobs and owner notices stay worker-node.ts's own jobs", async () => {
  const db = makeMockDb();
  const env: WorkerEnv = { DISCORD_APPLICATION_ID: "111222333444555666", TOKEN_ENCRYPTION_KEY: "ab".repeat(32) };
  const node = createWorkerNode(env, { db, mode: "dispatch" });
  assert.ok(node.rounds);
  assert.deepEqual(Object.keys(node.rounds).sort(), ["registrar", "serverCommands", "serverProfiles"]);
  await node.close();
  const full = createWorkerNode(env, { db, mode: "full" });
  assert.ok(full.runOwnerNotices);
  assert.ok(full.runMoneyTick);
  await full.close();
});

test("owner notices and first-user tips send through the paced REST client, not the node's own", async () => {
  const env: WorkerEnv = {
    DISCORD_APPLICATION_ID: "111222333444555666", DISCORD_TOKEN: "test-token", TOKEN_ENCRYPTION_KEY: "ab".repeat(32),
  };
  const full = createWorkerNode(env, { db: makeMockDb(), mode: "full" });
  // OwnerNotices keeps its options private; the REST client it was given is what's checked.
  const notices = full.ownerNotices as unknown as { options: { rest: { globalPerSecond: number }; tips?: { options: { rest: unknown } } } };
  assert.ok(notices?.options.tips);
  const paced = notices.options.rest;
  assert.equal(paced.globalPerSecond, 1);
  assert.equal(notices.options.tips.options.rest, paced);
  assert.notEqual(paced, full.rest);
  assert.ok(full.rest!.globalPerSecond > 1);
  await full.close();
});

test("a shared GUILD_CREATE enqueues guild commands only when camel just joined", async () => {
  const db = makeMockDb(), slow = mockQueue(), fast = mockQueue(), guild = "111222333444555666";
  const env: WorkerEnv = { INTERNAL_SECRET: "internal-test", SLOW_QUEUE: slow.queue, JOBS_QUEUE: fast.queue };
  for (const age of [0, 3600_000]) {
    slow.items.length = 0;
    const response = await handleWorkerRequest(new Request("https://bots.example/_internal/gateway/dispatch", {
      method: "POST", headers: { "content-type": "application/json", "x-internal-secret": "internal-test" },
      body: JSON.stringify({ source: "shared", shardId: 0, totalShards: 1, type: "GUILD_CREATE",
        data: { id: guild, joined_at: new Date(Date.now() - age).toISOString() }, receivedAt: Date.now() }),
    }), env, undefined, { db });
    assert.equal(response.status, 200);
    assert.deepEqual(slow.items, age === 0 ? [{ body: { kind: "round", round: "guild_commands", guild } }] : []);
  }
  assert.deepEqual(fast.items, []);
});
