import assert from "node:assert/strict";
import { test } from "node:test";
import { BotAgents } from "../src/app/agents.ts";
import { CamelRunError } from "../src/app/camelrun.ts";

function makeAgents(options: {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number }>;
  deleteAgent: (agentId: string) => Promise<void>;
}) {
  const db = {
    query: options.query,
    connect: async () => {
      throw new Error("sweepIdle must not open a Postgres transaction across remote HTTP calls");
    },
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

test("BotAgents.sweepIdle claims rows atomically before remote delete, ignores 404 ghost rows, and restores rows on transient failure", async t => {
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));

  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const events: string[] = [];
  const deletedRemote: string[] = [];
  const createdAt = new Date("2026-10-01T00:00:00Z");
  const lastUsedAt = new Date("2026-10-02T00:00:00Z");

  const agents = makeAgents({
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
      if (sql.includes("delete from bot_agents")) {
        const [bot, name, key, agentId] = params as [string, string, string, string];
        events.push(`db_claim:${agentId}`);
        // Simulate k3 having become active concurrently (guarded DELETE RETURNING returns 0 rows).
        if (agentId === "agt_raced_active") return { rows: [], rowCount: 0 };
        return {
          rows: [{ bot, name, key, agent_id: agentId, created_at: createdAt, last_used_at: lastUsedAt, subject: "bot:b1" }],
          rowCount: 1,
        };
      }
      if (sql.includes("insert into bot_agents")) {
        events.push(`db_restore:${params?.[3]}`);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("delete from preview_agents")) {
        const agentId = params?.[0] as string;
        events.push(`db_claim:${agentId}`);
        if (agentId === "agt_preview_raced") return { rows: [], rowCount: 0 };
        return {
          rows: [{ bot: "b1", generation: 1, code: "draft", name: "support", key: "pk", agent_id: agentId, tools: [{ name: "ping" }], created_at: createdAt, last_used_at: lastUsedAt }],
          rowCount: 1,
        };
      }
      if (sql.includes("insert into preview_agents")) {
        events.push(`db_restore:${params?.[5]}`);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId) {
      events.push(`remote_delete:${agentId}`);
      deletedRemote.push(agentId);
      if (agentId === "agt_ghost_404" || agentId === "agt_preview_404") {
        throw new CamelRunError(404, "Agent not found");
      }
      if (agentId === "agt_err_500" || agentId === "agt_preview_500") {
        throw new CamelRunError(500, "Upstream failure");
      }
    },
  });

  const deletedCount = await agents.sweepIdle(14, 50);

  // Only agt_ghost_404 and agt_preview_404 counted as deleted; raced rows were never deleted remotely; 500s restored.
  assert.equal(deletedCount, 2);
  assert.deepEqual(deletedRemote, ["agt_ghost_404", "agt_err_500", "agt_preview_404", "agt_preview_500"]);
  assert.deepEqual(events, [
    "db_claim:agt_ghost_404",
    "remote_delete:agt_ghost_404",
    "db_claim:agt_err_500",
    "remote_delete:agt_err_500",
    "db_restore:agt_err_500",
    "db_claim:agt_raced_active",
    "db_claim:agt_preview_404",
    "remote_delete:agt_preview_404",
    "db_claim:agt_preview_500",
    "remote_delete:agt_preview_500",
    "db_restore:agt_preview_500",
    "db_claim:agt_preview_raced",
  ]);

  // No SELECT ... FOR UPDATE (tx-free)
  const selectBot = queries.find(q => q.sql.includes("select bot, name, key, agent_id from bot_agents"))!;
  assert.ok(!/for update/i.test(selectBot.sql), "candidate SELECT must not use FOR UPDATE outside a tx");

  // Individual guarded DELETE ... RETURNING checks agent_id, last_used_at, and active turns
  const botDeletes = queries.filter(q => q.sql.includes("delete from bot_agents"));
  assert.equal(botDeletes.length, 3);
  for (const del of botDeletes) {
    assert.match(del.sql, /agent_id = \$4/);
    assert.match(del.sql, /last_used_at < now\(\) - \$5 \* interval '1 day'/);
    assert.match(del.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = bot_agents\.agent_id and t\.state <> 'delivered'\)/);
    assert.match(del.sql, /returning \*/i);
  }

  // Transient 500 failure restores claimed bot_agents and preview_agents rows with ON CONFLICT DO NOTHING
  const botRestores = queries.filter(q => q.sql.includes("insert into bot_agents"));
  assert.equal(botRestores.length, 1);
  assert.match(botRestores[0]!.sql, /on conflict \(bot, name, key\) do nothing/i);
  assert.equal(botRestores[0]!.params?.[3], "agt_err_500");

  const previewDeletes = queries.filter(q => q.sql.includes("delete from preview_agents"));
  assert.equal(previewDeletes.length, 3);
  assert.match(previewDeletes[0]!.sql, /last_used_at < now\(\) - interval '7 days'/);
  assert.match(previewDeletes[0]!.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = preview_agents\.agent_id and t\.state <> 'delivered'\)/);
  assert.match(previewDeletes[0]!.sql, /returning \*/i);

  const previewRestores = queries.filter(q => q.sql.includes("insert into preview_agents"));
  assert.equal(previewRestores.length, 1);
  assert.match(previewRestores[0]!.sql, /on conflict \(bot, generation, code, name, key\) do nothing/i);
  assert.equal(previewRestores[0]!.params?.[5], "agt_preview_500");
  assert.equal(previewRestores[0]!.params?.[6], JSON.stringify([{ name: "ping" }]));

  assert.equal(errors.length, 2);
  assert.match(errors[0]!, /agent_idle_delete_failed/);
  assert.match(errors[1]!, /preview_agent_idle_delete_failed/);
});

test("BotAgents.sweepIdle concurrency regression: reactivated agent between SELECT and claim is never deleted remotely", async t => {
  t.mock.method(console, "log", () => {});

  // Stateful mock table simulating a concurrent send() updating last_used_at & inserting a running turn
  // right after sweepIdle's candidate SELECT returns.
  let rowState: { lastUsedMs: number; hasActiveTurn: boolean; present: boolean } = {
    lastUsedMs: Date.now() - 30 * 86_400_000,
    hasActiveTurn: false,
    present: true,
  };
  const deletedRemote: string[] = [];
  let releaseClaim!: () => void;
  const selectDone = new Promise<void>(resolve => { releaseClaim = resolve; });
  let waitBeforeClaim!: () => void;
  const claimGate = new Promise<void>(resolve => { waitBeforeClaim = resolve; });

  const agents = makeAgents({
    async query(sql, params) {
      if (sql.includes("select bot, name, key, agent_id from bot_agents")) {
        releaseClaim();
        return { rows: [{ bot: "b1", name: "support", key: "k_live", agent_id: "agt_reactivated" }] };
      }
      if (sql.includes("delete from bot_agents")) {
        await claimGate;
        const idleCutoff = Date.now() - Number(params?.[4] ?? 14) * 86_400_000;
        if (rowState.present && rowState.lastUsedMs < idleCutoff && !rowState.hasActiveTurn) {
          rowState.present = false;
          return {
            rows: [{ bot: "b1", name: "support", key: "k_live", agent_id: "agt_reactivated", created_at: new Date(0), last_used_at: new Date(rowState.lastUsedMs) }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId) {
      deletedRemote.push(agentId);
    },
  });

  const sweepPromise = agents.sweepIdle(14, 50);
  await selectDone;
  // Concurrent send() reactivates the agent before sweepIdle's atomic DELETE runs.
  rowState = { lastUsedMs: Date.now(), hasActiveTurn: true, present: true };
  waitBeforeClaim();

  const deletedCount = await sweepPromise;
  assert.equal(deletedCount, 0);
  assert.deepEqual(deletedRemote, [], "reactivated agent must never be deleted remotely");
  assert.equal(rowState.present, true, "reactivated agent row must remain intact");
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
