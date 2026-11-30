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

test("BotAgents.sweepIdle runs outside any DB tx, ignores 404 ghost rows, and guards individual deletes", async t => {
  t.mock.method(console, "log", () => {});
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => errors.push(line));

  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const deletedRemote: string[] = [];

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
          rows: [{ bot: "b1", agent_id: "agt_preview_404" }],
        };
      }
      if (sql.includes("delete from bot_agents")) {
        // Simulate k3 having become active concurrently (guarded DELETE deletes 0 rows).
        const agentId = params?.[3];
        return { rows: [], rowCount: agentId === "agt_raced_active" ? 0 : 1 };
      }
      if (sql.includes("delete from preview_agents")) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    async deleteAgent(agentId) {
      deletedRemote.push(agentId);
      if (agentId === "agt_ghost_404" || agentId === "agt_preview_404") {
        throw new CamelRunError(404, "Agent not found");
      }
      if (agentId === "agt_err_500") {
        throw new CamelRunError(500, "Upstream failure");
      }
    },
  });

  const deletedCount = await agents.sweepIdle(14, 50);

  // Only agt_ghost_404 and agt_preview_404 counted as deleted (agt_err_500 threw 500; agt_raced_active had rowCount=0).
  assert.equal(deletedCount, 2);
  assert.deepEqual(deletedRemote, ["agt_ghost_404", "agt_err_500", "agt_raced_active", "agt_preview_404"]);

  // No SELECT ... FOR UPDATE (tx-free)
  const selectBot = queries.find(q => q.sql.includes("select bot, name, key, agent_id from bot_agents"))!;
  assert.ok(!/for update/i.test(selectBot.sql), "candidate SELECT must not use FOR UPDATE outside a tx");

  // Individual guarded DELETEs check agent_id, last_used_at, and active turns
  const botDeletes = queries.filter(q => q.sql.includes("delete from bot_agents"));
  assert.equal(botDeletes.length, 2, "must not delete DB row on non-404 remote failure");
  for (const del of botDeletes) {
    assert.match(del.sql, /agent_id = \$4/);
    assert.match(del.sql, /last_used_at < now\(\) - \$5 \* interval '1 day'/);
    assert.match(del.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = bot_agents\.agent_id and t\.state <> 'delivered'\)/);
  }
  assert.deepEqual(botDeletes.map(d => d.params?.[3]), ["agt_ghost_404", "agt_raced_active"]);

  const previewDeletes = queries.filter(q => q.sql.includes("delete from preview_agents"));
  assert.equal(previewDeletes.length, 1);
  assert.match(previewDeletes[0]!.sql, /last_used_at < now\(\) - interval '7 days'/);
  assert.match(previewDeletes[0]!.sql, /not exists \(select 1 from bot_agent_turns t where t\.agent_id = preview_agents\.agent_id and t\.state <> 'delivered'\)/);

  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /agent_idle_delete_failed/);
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
