import assert from "node:assert/strict";
import { test } from "node:test";
import { BotAgents } from "../src/app/agents.ts";
import { CamelRunError } from "../src/app/camelrun.ts";

function makeAgents(options: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>;
  deleteAgent: (agentId: string, signal?: AbortSignal) => Promise<void>;
  onTxEvent?: (event: string) => void;
}) {
  const db = {
    query: options.query,
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        const norm = sql.trim().toLowerCase();
        if (norm === "begin" || norm === "commit" || norm === "rollback") {
          options.onTxEvent?.(norm);
          return { rows: [], rowCount: 0 };
        }
        return options.query(sql, params);
      },
      release: () => {},
    }),
  };
  const agents = new BotAgents({
    db: db as any,
    camelRun: { url: "https://camelrun.test", apiKey: "test-key" },
    versions: { releasedManifest: async () => ({ version: 1, manifest: { agents: { support: { instructions: "hi" } } } }) } as any,
    node: "test-node",
    dailyUsd: 5,
  });
  agents.camelRun.deleteAgent = options.deleteAgent;
  return agents;
}

test("BotAgents.sweepIdle locks rows with FOR UPDATE SKIP LOCKED across bounded remote delete, ignores 404 ghost rows, and rolls back on transient failure", async t => {
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));

  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const events: string[] = [];
  const deletedRemote: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];

  const agents = makeAgents({
    onTxEvent: event => events.push(`tx:${event}`),
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes("select bot, name, key, agent_id from bot_agents")) {
        return {
          rows: [
            { bot: "b1", name: "support", key: "k1", agent_id: "agt_ghost_404" },
            { bot: "b1", name: "support", key: "k2", agent_id: "agt_err_500" },
            { bot: "b1", name: "support", key: "k3", agent_id: "agt_raced_active" },
          ],
        };
      }
      if (sql.includes("select agent_id, bot from preview_agents")) {
        return {
          rows: [
            { bot: "b1", agent_id: "agt_preview_404" },
            { bot: "b1", agent_id: "agt_preview_500" },
            { bot: "b1", agent_id: "agt_preview_raced" },
          ],
        };
      }
      if (sql.includes("select agent_id from bot_agents") && /for update skip locked/i.test(sql)) {
        const agentId = params?.[3] as string;
        events.push(`db_lock:${agentId}`);
        if (agentId === "agt_raced_active") return { rows: [], rowCount: 0 };
        return { rows: [{ agent_id: agentId }], rowCount: 1 };
      }
      if (sql.includes("delete from bot_agents")) {
        events.push(`db_delete:${params?.[3]}`);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("select agent_id from preview_agents") && /for update skip locked/i.test(sql)) {
        const agentId = params?.[0] as string;
        events.push(`db_lock:${agentId}`);
        if (agentId === "agt_preview_raced") return { rows: [], rowCount: 0 };
        return { rows: [{ agent_id: agentId }], rowCount: 1 };
      }
      if (sql.includes("delete from preview_agents")) {
        events.push(`db_delete:${params?.[0]}`);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId, signal) {
      events.push(`remote_delete:${agentId}`);
      deletedRemote.push(agentId);
      signals.push(signal);
      if (agentId === "agt_ghost_404" || agentId === "agt_preview_404") {
        throw new CamelRunError(404, "Agent not found");
      }
      if (agentId === "agt_err_500" || agentId === "agt_preview_500") {
        throw new CamelRunError(500, "Upstream failure");
      }
    },
  });

  const deletedCount = await agents.sweepIdle(14, 50);

  // Only agt_ghost_404 and agt_preview_404 counted as deleted; raced rows were never deleted remotely; 500s rolled back.
  assert.equal(deletedCount, 2);
  assert.deepEqual(deletedRemote, ["agt_ghost_404", "agt_err_500", "agt_preview_404", "agt_preview_500"]);
  assert.ok(signals.every(s => s instanceof AbortSignal), "sweepIdle must pass a bounded AbortSignal to deleteRemoteAgent");
  assert.deepEqual(events, [
    "tx:begin",
    "db_lock:agt_ghost_404",
    "remote_delete:agt_ghost_404",
    "db_delete:agt_ghost_404",
    "tx:commit",
    "tx:begin",
    "db_lock:agt_err_500",
    "remote_delete:agt_err_500",
    "tx:rollback",
    "tx:begin",
    "db_lock:agt_raced_active",
    "tx:commit",
    "tx:begin",
    "db_lock:agt_preview_404",
    "remote_delete:agt_preview_404",
    "db_delete:agt_preview_404",
    "tx:commit",
    "tx:begin",
    "db_lock:agt_preview_500",
    "remote_delete:agt_preview_500",
    "tx:rollback",
    "tx:begin",
    "db_lock:agt_preview_raced",
    "tx:commit",
  ]);

  // Candidate SELECT outside transaction must not use FOR UPDATE.
  const selectBot = queries.find(q => q.sql.includes("select bot, name, key, agent_id from bot_agents"))!;
  assert.ok(!/for update/i.test(selectBot.sql));

  // Individual lock queries re-check idle threshold, active turns, and use FOR UPDATE SKIP LOCKED.
  const botLocks = queries.filter(q => q.sql.includes("select agent_id from bot_agents") && /for update skip locked/i.test(q.sql));
  assert.equal(botLocks.length, 3);
  for (const lock of botLocks) {
    assert.match(lock.sql, /agent_id = \$4/);
    assert.match(lock.sql, /last_used_at < now\(\) - \$5 \* interval '1 day'/);
    assert.match(lock.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = bot_agents\.agent_id and t\.state <> 'delivered'\)/);
  }

  const previewLocks = queries.filter(q => q.sql.includes("select agent_id from preview_agents") && /for update skip locked/i.test(q.sql));
  assert.equal(previewLocks.length, 3);
  assert.match(previewLocks[0]!.sql, /last_used_at < now\(\) - interval '7 days'/);
  assert.match(previewLocks[0]!.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = preview_agents\.agent_id and t\.state <> 'delivered'\)/);

  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /agent_idle_delete_failed/);
  assert.match(errors[1]!, /preview_agent_idle_delete_failed/);
});

test("BotAgents.sweepIdle concurrency regression: reactivated agent between SELECT and lock is never deleted remotely", async t => {
  t.mock.method(console, "log", () => {});

  let rowState: { lastUsedMs: number; hasActiveTurn: boolean; present: boolean } = {
    lastUsedMs: Date.now() - 30 * 86_400_000,
    hasActiveTurn: false,
    present: true,
  };
  const deletedRemote: string[] = [];
  let releaseSelect!: () => void;
  const selectDone = new Promise<void>(resolve => { releaseSelect = resolve; });
  let releaseLockGate!: () => void;
  const lockGate = new Promise<void>(resolve => { releaseLockGate = resolve; });

  const agents = makeAgents({
    async query(sql, params) {
      if (sql.includes("select bot, name, key, agent_id from bot_agents")) {
        releaseSelect();
        return { rows: [{ bot: "b1", name: "support", key: "k_live", agent_id: "agt_reactivated" }] };
      }
      if (sql.includes("select agent_id from bot_agents") && /for update skip locked/i.test(sql)) {
        await lockGate;
        const idleCutoff = Date.now() - Number(params?.[4] ?? 14) * 86_400_000;
        if (rowState.present && rowState.lastUsedMs < idleCutoff && !rowState.hasActiveTurn) {
          return { rows: [{ agent_id: "agt_reactivated" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("delete from bot_agents")) {
        rowState.present = false;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId) {
      deletedRemote.push(agentId);
    },
  });

  const sweepPromise = agents.sweepIdle(14, 50);
  await selectDone;
  // Concurrent send() reactivates the agent before sweepIdle acquires FOR UPDATE SKIP LOCKED.
  rowState = { lastUsedMs: Date.now(), hasActiveTurn: true, present: true };
  releaseLockGate();

  const deletedCount = await sweepPromise;
  assert.equal(deletedCount, 0);
  assert.deepEqual(deletedRemote, [], "reactivated agent must never be deleted remotely");
  assert.equal(rowState.present, true, "reactivated agent row must remain intact");
});

test("BotAgents.sweepIdle concurrency regression: concurrent agent reactivation blocks on row lock until remote delete completes", async t => {
  t.mock.method(console, "log", () => {});

  // Simulate Postgres READ COMMITTED row locking on (bot, name, key):
  // sweepIdle acquires FOR UPDATE SKIP LOCKED, starts deleteRemoteAgent, and only deletes & commits afterwards.
  // A concurrent send() -> agentFor() running UPDATE bot_agents SET last_used_at = now() MUST block on that row lock
  // until sweepIdle commits, so upsertV2Agent cannot run until AFTER deleteRemoteAgent has finished.
  let rowPresent = true;
  let rowLockedBySweep = false;
  let releaseRowLock: (() => void) | null = null;
  const rowLockWait = () => new Promise<void>(resolve => { releaseRowLock = resolve; });
  let rowLockPromise: Promise<void> | null = null;

  let remoteDeleteStarted!: () => void;
  const onRemoteDeleteStarted = new Promise<void>(resolve => { remoteDeleteStarted = resolve; });
  let finishRemoteDelete!: () => void;
  const remoteDeleteGate = new Promise<void>(resolve => { finishRemoteDelete = resolve; });

  const order: string[] = [];

  const agents = makeAgents({
    onTxEvent(event) {
      if (event === "commit" || event === "rollback") {
        if (rowLockedBySweep) {
          rowLockedBySweep = false;
          releaseRowLock?.();
          releaseRowLock = null;
        }
      }
    },
    async query(sql) {
      if (sql.includes("select bot, name, key, agent_id from bot_agents")) {
        return { rows: [{ bot: "b1", name: "support", key: "k_shared", agent_id: "agt_old" }] };
      }
      if (sql.includes("select agent_id from bot_agents") && /for update skip locked/i.test(sql)) {
        if (!rowPresent) return { rows: [], rowCount: 0 };
        rowLockedBySweep = true;
        rowLockPromise = rowLockWait();
        order.push("sweep:row_locked");
        return { rows: [{ agent_id: "agt_old" }], rowCount: 1 };
      }
      if (sql.includes("delete from bot_agents")) {
        rowPresent = false;
        order.push("sweep:db_deleted");
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("update bot_agents set last_used_at = now()")) {
        order.push("send:update_attempted");
        if (rowLockedBySweep && rowLockPromise) await rowLockPromise;
        order.push(rowPresent ? "send:update_hit" : "send:update_miss_after_sweep");
        return { rows: rowPresent ? [{ agent_id: "agt_old", subject: "bot:b1", owner: null }] : [], rowCount: rowPresent ? 1 : 0 };
      }
      if (sql.includes("select count(*)::int as n from bot_agents")) return { rows: [{ n: 0 }], rowCount: 1 };
      if (sql.includes("select name from discord_bots")) return { rows: [{ name: "Support" }], rowCount: 1 };
      if (sql.includes("select owner from app_bots")) return { rows: [], rowCount: 0 };
      if (sql.includes("information_schema.columns")) return { rows: [{ column_name: "subject" }], rowCount: 1 };
      if (sql.includes("insert into bot_agents")) {
        order.push("send:db_remembered_new");
        rowPresent = true;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId) {
      order.push(`sweep:remote_delete_start:${agentId}`);
      remoteDeleteStarted();
      await remoteDeleteGate;
      order.push(`sweep:remote_delete_done:${agentId}`);
    },
  });

  // Intercept upsertV2Agent via fetch on the camelRun v2 endpoint.
  (agents as any).upsertV2Agent = async () => {
    order.push("send:remote_upsert_new");
    return { id: "agt_fresh" };
  };

  const sweepPromise = agents.sweepIdle(14, 50);
  await onRemoteDeleteStarted;

  // Concurrent agentFor() runs while sweepIdle's remote delete is still in-flight!
  const agentForPromise = (agents as any).agentFor("b1", "support", "k_shared", {
    agents: { support: { instructions: "hi" } },
  });
  await new Promise(resolve => setTimeout(resolve, 15));

  // Verify upsertV2Agent has NOT executed while deleteRemoteAgent is in-flight!
  assert.ok(!order.includes("send:remote_upsert_new"), "concurrent send() must not upsert deterministic key while remote delete is in-flight");

  finishRemoteDelete();
  const [deletedCount, newAgentId] = await Promise.all([sweepPromise, agentForPromise]);

  assert.equal(deletedCount, 1);
  assert.equal(newAgentId, "agt_fresh");
  assert.deepEqual(order, [
    "sweep:row_locked",
    "sweep:remote_delete_start:agt_old",
    "send:update_attempted",
    "sweep:remote_delete_done:agt_old",
    "sweep:db_deleted",
    "send:update_miss_after_sweep",
    "send:remote_upsert_new",
    "send:db_remembered_new",
  ]);
});

test("BotAgents.removePreview, reset, and removeBot ignore HTTP 404 ghost rows and clean up DB rows", async t => {
  t.mock.method(console, "log", () => {});

  const executed: Array<{ sql: string; params?: unknown[] }> = [];
  const agents = makeAgents({
    async query(sql, params) {
      executed.push({ sql, params });
      if (sql.includes("select agent_id from preview_agents")) return { rows: [{ agent_id: "agt_prev_404" }] };
      if (sql.includes("select agent_id from bot_agents where bot = $1 and name = $2")) return { rows: [{ agent_id: "agt_reset_404" }] };
      if (sql.includes("select agent_id from bot_agents where bot = $1")) return { rows: [{ agent_id: "agt_bot_404" }] };
      return { rows: [], rowCount: 1 };
    },
    async deleteAgent() {
      throw new CamelRunError(404, "Agent already gone");
    },
  });

  await agents.removePreview("bot-1");
  assert.ok(executed.some(q => q.sql.includes("delete from preview_agents") && q.params?.[0] === "agt_prev_404"));

  executed.length = 0;
  await agents.reset("bot-1", "support", "room-1");
  assert.ok(executed.some(q => q.sql.includes("delete from bot_agents where bot = $1 and name = $2 and key = $3")));

  executed.length = 0;
  await agents.removeBot("bot-1");
  assert.ok(executed.some(q => q.sql.includes("delete from preview_agents") && q.params?.[0] === "agt_prev_404"));
  assert.ok(executed.some(q => q.sql.includes("delete from bot_agents where agent_id = $1") && q.params?.[0] === "agt_bot_404"));
  assert.ok(executed.some(q => q.sql.includes("delete from bot_agent_definitions")));
  assert.ok(executed.some(q => q.sql.includes("delete from bot_agent_turns")));
});
