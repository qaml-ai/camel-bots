// How src/api/mcp.ts logs a camel-builder turn's end, with its neighbours stubbed: a credit stop is a refusal in the logs
// though the client reads `done`, a failure says why as a code (never its words), and a turn out of time says how to go on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createMcp, MCP_SWEPT_AT_KEY, type McpConfig } from "../src/api/mcp.ts";
import { TURN_LIMIT_REPLY } from "../src/api/builder.ts";
import { testDatabase } from "./storage-helpers.ts";

const REQUEST = "mcp_0123456789abcdef01234567";
const CREDIT = { stopped: "spend_limit", code: "end_user_credit", limit: "end_user", reason: "balance", bucket: "builder", endUser: "ana", error: "This end user is out of credit" };

/** get_builder_reply on a turn ended with `record`: what the client got, and the lines logged. */
async function reply(record: Record<string, unknown>) {
  const lines: Array<Record<string, any>> = [];
  const { log } = console;
  console.log = (...args: unknown[]) => { try { lines.push(JSON.parse(String(args[0]))); } catch {} };
  const statuses: unknown[] = [];
  const db = { query: async (sql: string, args: unknown[] = []) => {
    if (/^select id, name from users/.test(sql)) return { rows: [{ id: "ana", name: "Ana" }] };
    if (/from builder_agents/.test(sql)) return { rows: [{ agent: "agent-1" }] };
    if (/update mcp_turns set polls/.test(sql)) return { rows: [{ polls: 1 }] };
    if (/update mcp_turns set delivered_at/.test(sql)) { statuses.push(args[2]); return { rows: [{ polls: 1, wait_ms: 500, late: false }] }; }
    return { rows: [] };
  } };
  const ended = { id: REQUEST, state: "completed", ...record };
  const mcp = createMcp({
    db, publicUrl: "https://bots.example", turnWaitMs: 1000,
    oauth: { authenticate: async () => ({ owner: "ana", client: "ChatGPT" }), counts: { count() {} } },
    camelRun: { request: async () => ended, requestOrNull: async () => ended },
    bots: {}, builder: { limits: { dailyUsd: 1 }, managers: { sentBy: async () => [] }, v2ForAgent: async () => undefined },
    paidCredits: { applicationId: "500000000000000001" },
    installLink: async () => "",
  } as unknown as McpConfig);
  try {
    const response = await mcp(new Request("https://bots.example/mcp", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_builder_reply", arguments: { requestId: REQUEST } },
    }) }));
    const { result } = await response.json() as { result: { structuredContent: { builder: Record<string, unknown> } } };
    const line = (type: string) => lines.find(entry => entry.type === type)!;
    return { builder: result.structuredContent.builder, call: line("mcp_call"), delivered: line("mcp_turn_delivered"), statuses };
  } finally { console.log = log; }
}

test("a credit stop logs as a refusal, and the client gets what it always did", async () => {
  const stopped = await reply({ status: "failed", outcome: { result: CREDIT } });
  assert.deepEqual([stopped.call.outcome, stopped.call.code, stopped.call.status], ["refused", "credits", "refused"]);
  assert.deepEqual([stopped.delivered.outcome, stopped.delivered.code, stopped.delivered.status], ["refused", "credits", "refused"]);
  assert.deepEqual(stopped.statuses, ["refused"]);
  assert.deepEqual(Object.keys(stopped.builder).sort(), ["note", "reply", "requestId", "status"]);
  assert.deepEqual([stopped.builder.status, stopped.builder.reply], ["done", ""]);

  // Mid-way: what it wrote still goes, and the log says it wrote something. Refused as it came to start, the same.
  const midway = await reply({ status: "failed", outcome: { result: { ...CREDIT, reply: "So far" } } });
  assert.deepEqual([midway.builder.status, midway.builder.reply, midway.call.outcome, midway.call.partial], ["done", "So far", "refused", true]);
  const atStart = await reply({ status: "failed", outcome: { error: "This end user is out of credit" } });
  assert.deepEqual([atStart.builder.status, atStart.call.outcome, atStart.call.code], ["done", "refused", "credits"]);
});

test("a failed turn logs its reason as a code, never the error's words", async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ result: { error: "Model stream stalled: secret words", code: "model_stream_stalled" } }, "model_stream_stalled"],
    [{ result: { error: "Bad request: secret words", modelError: { errorClass: "bad_request" } } }, "bad_request"],
    [{ result: { error: "Compaction failed: secret words" } }, "compaction"],
    [{ result: { error: "The agent's context is too large", code: "context_too_large", stopped: "turn_limit" } }, "context_too_large"],
    [{ error: "secret words" }, "runtime"],
    [{ result: { error: "secret words" } }, "unknown"],
  ];
  for (const [outcome, reason] of cases) {
    const failed = await reply({ status: "failed", outcome });
    assert.deepEqual([failed.builder.status, failed.call.outcome, failed.call.status, failed.call.reason, failed.delivered.reason], ["failed", "ok", "failed", reason, reason]);
    assert.ok(!JSON.stringify([failed.call, failed.delivered]).includes("secret"));
    assert.equal(failed.builder.reason, undefined);
  }
});

test("a turn out of time, as camelRun ends one (with an error), says how to go on", async () => {
  const late = await reply({ status: "failed", stopped: "turn_limit", outcome: { result: { stopped: "turn_limit", code: "turn_limit", error: "This run stopped at its time limit of 5 minutes. Send another message to continue" } } });
  assert.deepEqual([late.builder.status, late.builder.reply, late.builder.error], ["done", TURN_LIMIT_REPLY, undefined]);
  assert.match(String(late.builder.note), /time limit for one answer\. To go on, send it "continue"/);
  assert.deepEqual([late.call.outcome, late.call.status, late.call.stopped, late.delivered.stopped], ["ok", "done", "turn_limit", "turn_limit"]);
});

test("MCP sweep is throttled across fresh createMcp instances via ops_state", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana-sweep', 'Ana') on conflict do nothing");
  await db.query("delete from ops_state where key = $1", [MCP_SWEPT_AT_KEY]);
  const sqls: string[] = [];
  const spyDb = {
    query: (sql: string, params?: unknown[]) => {
      sqls.push(sql);
      return db.query(sql, params);
    },
  };
  const post = async () => {
    sqls.length = 0;
    const mcp = createMcp({
      db: spyDb, publicUrl: "https://bots.example", turnWaitMs: 1000,
      oauth: { authenticate: async () => ({ owner: "ana-sweep", client: "ChatGPT" }), counts: { count() {} } },
      camelRun: { requestOrNull: async () => null },
      bots: {}, builder: { limits: { dailyUsd: 1 }, managers: { sentBy: async () => [] }, v2ForAgent: async () => undefined },
      installLink: async () => "",
    } as unknown as McpConfig);
    const res = await mcp(new Request("https://bots.example/mcp", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } }),
    }));
    assert.equal(res.status, 200);
    return sqls.some(sql => sql.includes("delete from mcp_turns"));
  };
  // First stateless Worker invocation claims mcp_swept_at and runs the sweep.
  assert.equal(await post(), true);
  // Second fresh createMcp invocation within 10 minutes skips all sweep queries.
  assert.equal(await post(), false);
  // Once mcp_swept_at ages past 10 minutes, the next fresh invocation runs the sweep again.
  await db.query("update ops_state set updated_at = now() - interval '11 minutes' where key = $1", [MCP_SWEPT_AT_KEY]);
  assert.equal(await post(), true);
});
