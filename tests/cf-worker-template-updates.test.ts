import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import type { BuilderConfig } from "../src/api/builder.ts";
import { OwnerNotices, NOTICES_ACTOR } from "../src/ops/owner-notices.ts";
import { TEMPLATE_UPDATES_ACTOR } from "../src/templates/update-sweep.ts";
import { createWorkerNode, handleWorkerQueue, runWorkerScheduled, type WorkerEnv } from "../cloudflare-worker/src/index.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";

interface Query { sql: string; params?: unknown[] }

function database(failOn?: (sql: string) => boolean) {
  const queries: Query[] = [];
  const query = async (sql: string, params?: unknown[]) => {
    queries.push({ sql, params });
    if (failOn?.(sql)) throw new Error("test database unavailable");
    const rows = sql.includes("insert into bot_owners") ? [{ epoch: 1 }] : [];
    return { rows, rowCount: rows.length };
  };
  const db = { query, async connect() { return { query, release() {} }; }, async end() {} } as unknown as Db;
  return { db, queries };
}

function workerEnv(extra: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    INTERNAL_SECRET: "template-test-internal",
    OPS_TOKEN: "template-test-ops",
    PUBLIC_URL: "https://bots.example",
    DISCORD_APPLICATION_ID: "123456789012345678",
    TOKEN_ENCRYPTION_KEY: "01".repeat(32),
    CAMELRUN_API_KEY: "template-test-camelrun",
    ...extra,
  };
}

const at = (minute: number) => Date.parse(`2026-11-28T20:${String(minute).padStart(2, "0")}:00.000Z`);
const isTemplateJob = (job: WorkerQueueJob) => job.kind === "template_updates_sweep" || job.kind === "owner_notices_tick";

async function consume(db: Db, env: WorkerEnv, jobs: WorkerQueueJob[]) {
  const acknowledged: string[] = [];
  const result = await handleWorkerQueue({
    queue: "camel-bots-slow",
    messages: jobs.map((body, index) => ({
      id: `template-job-${index}`, timestamp: new Date(at(15)), attempts: 1, body,
      ack: () => { acknowledged.push(`template-job-${index}`); }, retry() {},
    })),
    ackAll() {}, retryAll() {},
  }, env, undefined, { db });
  assert.equal(result.acked, jobs.length);
  assert.equal(result.retried, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(acknowledged.length, jobs.length);
}

function assertLeasesClosed(queries: Query[], actor: string, expected: number) {
  const claims = queries.filter(({ sql, params }) => sql.includes("insert into bot_owners") && params?.[0] === actor);
  assert.equal(claims.length, expected, `${actor} must be claimed once per job`);
  const sessions: unknown[] = [];
  for (const claim of claims) {
    const [, node, session] = claim.params!;
    assert.match(String(node), /^cf-worker-/);
    sessions.push(session);
    assert.ok(queries.some(({ sql, params }) => sql.includes("insert into nodes") && params?.[0] === node && params?.[1] === session));
    assert.ok(queries.some(({ sql, params }) => sql.includes("delete from nodes where node = $1 and session = $2") && params?.[0] === node && params?.[1] === session));
  }
  assert.equal(new Set(sessions).size, expected, "jobs must not reuse a closed lease");
}

describe("Worker template updates and owner notices", () => {
  it("wires one template update service into Builder and the ops route even with automatic updates off", async t => {
    const { db } = database();
    const node = createWorkerNode(workerEnv(), { db });
    try {
      assert.ok(node.templateUpdates);
      assert.equal(node.templateUpdates.enabled, false);
      assert.ok(node.builder);
      const config = (node.builder as unknown as { config: BuilderConfig }).config;
      assert.equal(config.templateUpdates, node.templateUpdates);
      assert.ok(node.builder.toolset().template_updates);
      assert.ok(node.builder.toolset().update_templates);

      const dryRun = t.mock.method(node.templateUpdates, "dryRun", async () => ({ bots: [], next: null }));
      const response = await node.ops!(new Request("https://bots.example/ops/template-updates?limit=7", {
        headers: { authorization: "Bearer template-test-ops" },
      }));
      assert.equal(response?.status, 200);
      const body = await response!.json() as { enabled: boolean; templatesVersion: number };
      assert.equal(body.enabled, false);
      assert.equal(body.templatesVersion, node.templateUpdates.templatesVersion);
      assert.deepEqual(dryRun.mock.calls[0]?.arguments, [{ assumeEnabled: true, limit: 7 }]);
    } finally { await node.close(); }
  });

  it("passes owner notices and their environment settings into the ops route", async () => {
    for (const [extra, sending, sendingTips, sendingWinBack] of [
      [{}, true, true, false],
      [{ OWNER_TIPS: "off", MCP_WIN_BACK: "on" }, true, false, false],
      [{ MCP_WIN_BACK: "on" }, true, true, true],
      [{ OWNER_NOTICES: "off", MCP_WIN_BACK: "on" }, false, false, false],
    ] as const) {
      const { db } = database();
      const node = createWorkerNode(workerEnv(extra), { db });
      try {
        assert.ok(node.ownerNotices instanceof OwnerNotices);
        assert.equal(node.ownerNotices.sending, sending);
        const response = await node.ops!(new Request("https://bots.example/ops/notices", {
          headers: { authorization: "Bearer template-test-ops" },
        }));
        assert.equal(response?.status, 200);
        const body = await response!.json() as { sending: boolean; sendingTips: boolean; sendingWinBack: boolean };
        assert.equal(body.sending, sending);
        assert.equal(body.sendingTips, sendingTips);
        assert.equal(body.sendingWinBack, sendingWinBack);
      } finally { await node.close(); }
    }
    const { db } = database();
    const node = createWorkerNode(workerEnv({ TOKEN_ENCRYPTION_KEY: undefined }), { db });
    try { assert.equal(node.ownerNotices, undefined); }
    finally { await node.close(); }
  });

  it("enqueues the sweep at :15/:45 and notices every five minutes, respecting both gates", async () => {
    const { db } = database();
    const queued: WorkerQueueJob[] = [];
    const queue = {
      async send(body: WorkerQueueJob) { queued.push(body); },
      async sendBatch(items: Iterable<{ body: WorkerQueueJob }>) { for (const { body } of items) queued.push(body); },
    };
    const kinds = async (minute: number, extra: Partial<WorkerEnv> = {}, fallback = false) => {
      queued.length = 0;
      await runWorkerScheduled({ cron: "* * * * *", scheduledTime: at(minute) }, {
        ...workerEnv(), JOBS_QUEUE: queue, ...(fallback ? {} : { SLOW_QUEUE: queue }), ...extra,
      }, undefined, { db, now: () => at(minute) });
      return queued.filter(isTemplateJob).map(({ kind }) => kind);
    };
    assert.deepEqual(await kinds(15), []);
    assert.deepEqual(await kinds(15, { TEMPLATE_AUTO_UPDATES: "on" }), ["template_updates_sweep"]);
    assert.deepEqual(await kinds(45, { TEMPLATE_AUTO_UPDATES: "on" }), ["template_updates_sweep"]);
    assert.deepEqual(await kinds(14, { TEMPLATE_AUTO_UPDATES: "on" }), []);
    for (const minute of [2, 7, 12, 57]) assert.deepEqual(await kinds(minute), ["owner_notices_tick"]);
    assert.deepEqual(await kinds(15, { TEMPLATE_AUTO_UPDATES: "on", OPS_WATCH: "off" }), []);
    assert.deepEqual(await kinds(2, { OPS_WATCH: "off" }), []);
    // Turning sending off still lets the round track incidents.
    assert.deepEqual(await kinds(2, { OWNER_NOTICES: "off" }), ["owner_notices_tick"]);
    assert.deepEqual(await kinds(45, { TEMPLATE_AUTO_UPDATES: "on" }, true), ["template_updates_sweep"]);
  });

  it("runs each sweep under a fresh invocation lease and reads its batch size from Worker env", async () => {
    const { db, queries } = database();
    await consume(db, workerEnv({ TEMPLATE_AUTO_UPDATES: "on", TEMPLATE_AUTO_UPDATES_BATCH: "3" }), [
      { kind: "template_updates_sweep" }, { kind: "template_updates_sweep" },
    ]);
    assertLeasesClosed(queries, TEMPLATE_UPDATES_ACTOR, 2);
    const sweeps = queries.filter(({ sql }) => sql.includes("select b.bot from app_bots") && sql.includes("template_update_checks"));
    assert.equal(sweeps.length, 2);
    assert.equal(sweeps[0]?.params?.[1], 3);
    assert.equal(sweeps[1]?.params?.[1], 3);
  });

  it("a queued sweep is harmless after automatic updates are disabled", async () => {
    const { db, queries } = database();
    await consume(db, workerEnv({ TEMPLATE_AUTO_UPDATES: "off" }), [{ kind: "template_updates_sweep" }]);
    assert.equal(queries.some(({ sql }) => sql.includes("insert into bot_owners")), false);
    assert.equal(queries.some(({ sql }) => sql.includes("template_update_checks")), false);
  });

  it("releases the sweep lease when the template candidate query fails", async () => {
    const { db, queries } = database(sql => sql.includes("select b.bot from app_bots") && sql.includes("template_update_checks"));
    await consume(db, workerEnv({ TEMPLATE_AUTO_UPDATES: "on" }), [{ kind: "template_updates_sweep" }]);
    assertLeasesClosed(queries, TEMPLATE_UPDATES_ACTOR, 1);
  });

  it("runs owner notices from the queue, including template notices, and closes each lease", async () => {
    const { db, queries } = database();
    await consume(db, workerEnv(), [{ kind: "owner_notices_tick" }, { kind: "owner_notices_tick" }]);
    assertLeasesClosed(queries, NOTICES_ACTOR, 2);
    assert.ok(queries.some(({ sql }) => sql.includes("app_incidents")), "the incident round ran");
    assert.ok(queries.some(({ sql }) => sql.includes("template_updates") && sql.includes("notified_at")), "owner template notices were checked");
  });

  it("closes the owner-notice lease when tracking fails", async () => {
    const { db, queries } = database(sql => sql.includes("from discord_apps a join discord_bots"));
    await consume(db, workerEnv(), [{ kind: "owner_notices_tick" }]);
    assertLeasesClosed(queries, NOTICES_ACTOR, 1);
  });
});
