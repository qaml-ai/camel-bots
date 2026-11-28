import { test } from "node:test";
import assert from "node:assert/strict";
import { BotManagers, answerOf, MANAGER_OVERDUE_MS, MANAGER_TIMEOUT, type ManagersConfig } from "../src/api/bot-managers.ts";
import type { RequestRecord } from "../src/app/camelrun.ts";

test("manager answers reject explicit placeholders while retaining informational tasks, questions and costs", () => {
  const output = { summary: "placeholder", objective: "placeholder", saved: false, checks: "not_run", questions: [] };
  const record = (value: unknown): RequestRecord => ({ id: "r", state: "completed", outcome: { result: { output: value, usage: { costUsd: 0.2, subagentCostUsd: 0.3, imageCostUsd: 0.1 } } } });
  for (const summary of ["placeholder", "x", "", "TODO."]) {
    const answer = answerOf(record({ ...output, summary }));
    assert.equal(answer.status, "failed");
    assert.match(String(answer.answer.error), /placeholder/);
    assert.ok(Math.abs(answer.costUsd - 0.6) < 1e-9);
  }
  assert.equal(answerOf(record({ ...output, summary: "The existing /roll command already meets the requested behavior." })).status, "done");
  assert.equal(answerOf(record({ ...output, questions: ["Which server?"] })).status, "asked_back");
  for (const malformed of [{}, { ...output, questions: null }, { ...output, saved: "true" }]) assert.equal(answerOf(record(malformed)).status, "failed");
  const failedChecks = answerOf(record({ ...output, summary: "Checks found a type error", checks: "failed", status: "completed" }));
  assert.equal(failedChecks.status, "failed");
  assert.equal(failedChecks.answer.status, "failed");
  assert.equal(answerOf({ ...record(output), status: "failed", outcome: { error: "provider failed", result: { output } } }).status, "failed");

  // turn_limit returns clear continuation guidance preserving HEAD workspace edits.
  const turnLimited = answerOf({
    id: "r_tl", state: "completed", status: "failed",
    outcome: { result: { code: "turn_limit", error: "Max steps reached", usage: { costUsd: 0.4, outputTokens: 12_000 } } },
  });
  assert.equal(turnLimited.status, "failed");
  assert.equal(turnLimited.errorCode, "turn_limit");
  assert.equal(turnLimited.outputTokens, 12_000);
  assert.match(String(turnLimited.answer.error), /HEAD workspace edits are preserved/i);
  assert.match(String(turnLimited.answer.error), /continuation brief/i);

  // Completed run with null output, empty text, and >= 100k outputTokens logs empty_reasoning_exhausted.
  const exhausted = answerOf({
    id: "r_ex", state: "completed", status: "completed",
    outcome: { result: { reply: "", output: null, usage: { costUsd: 0.9, outputTokens: 128_000 } } },
  });
  assert.equal(exhausted.status, "failed");
  assert.equal(exhausted.errorCode, "empty_reasoning_exhausted");
  assert.equal(exhausted.answer.errorCode, "empty_reasoning_exhausted");
  assert.equal(exhausted.outputTokens, 128_000);
  assert.match(String(exhausted.answer.error), /HEAD workspace edits are preserved/i);
  assert.match(String(exhausted.answer.error), /tighter, narrower brief/i);
});

test("overdue manager cancellation retains the writer until completion, then delivers failure and advances", async () => {
  const row = { id: "brief", bot: "bot", agent: "manager", request: "request", person: "owner", state: "sent", status: "running", error: null as string | null, sent_at: new Date(0), created_at: new Date(0) };
  const updates: string[] = [];
  const calls: { method: string; path: string; body: unknown }[] = [];
  let runRecord: Record<string, unknown> = { id: "run_1", idempotencyKey: "request", agentId: "manager", status: "running", startedAt: Date.now() - MANAGER_OVERDUE_MS - 10_000 };
  let failAbort = true;
  let dispatched = 0;
  let delivered = 0;
  const config = {
    db: { query: async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("select *")) return { rows: [{ ...row }], rowCount: 1 };
      updates.push(sql);
      if (sql.includes("set error = $2")) row.error = String(args[1]);
      if (sql.includes("set state = 'ended'")) { row.state = "ended"; row.status = String(args[1]); }
      return { rows: [], rowCount: 1 };
    } },
    v2ApiKey: "test-v2-key",
    v2Fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (method === "GET") return Response.json(runRecord);
      if (failAbort) throw new Error("abort response lost");
      return Response.json({ aborted: true });
    },
  } as unknown as ManagersConfig;
  const managers = new BotManagers(config);
  managers.dispatch = async () => { dispatched++; };
  Object.assign(managers, { deliver: async () => { delivered++; return true; } });
  await assert.rejects(managers.step("brief"), /abort response lost/);
  assert.equal(row.state, "sent");
  assert.equal(dispatched, 0);
  failAbort = false;
  assert.equal(await managers.step("brief"), false);
  assert.deepEqual(calls.at(-1), { method: "POST", path: "/v2/agents/manager/abort", body: {} });
  assert.equal(row.state, "sent"); // successful abort acknowledgment alone cannot release the writer
  assert.equal(delivered, 0);
  runRecord = { id: "run_1", idempotencyKey: "request", agentId: "manager", status: "cancelled", error: { code: "aborted", message: "aborted" }, usage: { costUsd: 0.25 } };
  assert.equal(await managers.step("brief"), true);
  assert.equal(row.state, "ended");
  assert.equal(row.status, "failed");
  assert.equal(row.error, MANAGER_TIMEOUT);
  assert.equal(dispatched, 1);
  assert.equal(delivered, 1);
});

test("manager sweep eventually visits rows past its 40 row batch", async () => {
  const seen: string[] = [];
  const ids = Array.from({ length: 401 }, (_, i) => String(i).padStart(3, "0"));
  const managers = new BotManagers({ db: { query: async (_sql: string, [after, limit]: [string | null, number]) => ({ rows: ids.filter(id => after === null || id > after).slice(0, limit).map(id => ({ id })) }) } } as unknown as ManagersConfig);
  managers.step = async id => { seen.push(id); return false; };
  // 10 full batches of 40, then the last row (a short batch starts the next sweep over).
  for (let i = 0; i < 11; i++) await managers.sweep();
  assert.deepEqual(seen, ids);
});
