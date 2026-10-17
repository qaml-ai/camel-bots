// camelRun's 503 "This agent is served by another node; retry" (an agent's ownership moving between its nodes) is
// retried on every camelRun path of a node (src/app/camelrun.ts retryHandoffs; NodeConfig.camelRun.fetch).
import { test } from "node:test";
import assert from "node:assert/strict";
import { CamelRun, CamelRunError, retryHandoffs } from "../src/app/camelrun.ts";

const HANDOFF = () => new Response(JSON.stringify({ error: "This agent is served by another node; retry", code: "UNAVAILABLE" }), { status: 503, headers: { "content-type": "application/json" } });
const OK = () => new Response(JSON.stringify({ id: "r1", state: "running" }), { status: 202, headers: { "content-type": "application/json" } });

/** A fake camelRun answering `answers` in turn (the last again after), recording each call's method and body. */
function fake(...answers: Array<() => Response>) {
  const calls: Array<{ method: string; body: string | null }> = [];
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    calls.push({ method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
    return answers[Math.min(calls.length - 1, answers.length - 1)]!();
  };
  return { calls, fetch };
}

test("a handoff 503 once, then the call goes through: the same request sent again", async () => {
  const camelRun = fake(HANDOFF, OK);
  const client = new CamelRun({ url: "http://camelrun.test", apiKey: "k", fetch: retryHandoffs(camelRun.fetch, { baseMs: 5 }) });
  const record = await client.prompt("agent-1", { text: "hi", requestId: "r1" });
  assert.deepEqual(record, { id: "r1", state: "running" });
  assert.equal(camelRun.calls.length, 2);
  assert.equal(camelRun.calls[1]!.body, camelRun.calls[0]!.body, "the same prompt, idempotent by its requestId");
});

test("a handoff that lasts past the attempts is the 503 as it came; other 503s aren't retried", async () => {
  const stuck = fake(HANDOFF);
  const client = new CamelRun({ url: "http://camelrun.test", apiKey: "k", fetch: retryHandoffs(stuck.fetch, { baseMs: 1, attempts: 3 }) });
  await assert.rejects(client.prompt("agent-1", { text: "hi", requestId: "r2" }), (error: unknown) => error instanceof CamelRunError && error.status === 503 && /another node/.test(error.message));
  assert.equal(stuck.calls.length, 3);

  const other = fake(() => new Response(JSON.stringify({ error: "the database refused the request for now", code: "DATABASE_RETRY" }), { status: 503 }), OK);
  const plain = new CamelRun({ url: "http://camelrun.test", apiKey: "k", fetch: retryHandoffs(other.fetch, { baseMs: 1 }) });
  await assert.rejects(plain.prompt("agent-1", { text: "hi", requestId: "r3" }), (error: unknown) => error instanceof CamelRunError && error.status === 503);
  assert.equal(other.calls.length, 1);
});

test("the wait stops with the call's own signal", async () => {
  const camelRun = fake(HANDOFF, OK);
  const retrying = retryHandoffs(camelRun.fetch, { baseMs: 5_000, maxWaitMs: 5_000 });
  const started = Date.now();
  await assert.rejects(retrying("http://camelrun.test/v1/me", { signal: AbortSignal.timeout(50) }));
  assert.ok(Date.now() - started < 1_000);
  assert.equal(camelRun.calls.length, 1);
});
