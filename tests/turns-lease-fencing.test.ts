import assert from "node:assert/strict";
import { test } from "node:test";
import { Turns } from "../src/app/turns.ts";
import type { BotAgents } from "../src/app/agents.ts";
import type { RequestRecord } from "../src/app/camelrun.ts";
import type { BotDirectory, DiscordRest } from "../src/discord/index.ts";
import { createWorkerNode, handleWorkerQueue, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import type { WorkerQueueJob } from "../cloudflare-worker/src/request-scope.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

function makeTurns(
  node: string,
  options: {
    request?: (agentId: string, turnId: string, waitS: number, signal?: AbortSignal) => Promise<RequestRecord>;
    dispatch?: () => Promise<{ ran: true; node: string; outcome: { ok: true; wallMs: number; logs: [] } }>;
  } = {},
) {
  let polls = 0;
  let dispatches = 0;
  const agents = {
    camelRun: {
      request: async (agentId: string, turnId: string, waitS: number, signal?: AbortSignal) => {
        polls++;
        if (options.request) return options.request(agentId, turnId, waitS, signal);
        return { id: turnId, state: "done", outcome: { result: { reply: "ok", usage: { costUsd: 0 } } } } as unknown as RequestRecord;
      },
      events: async () => ({ cursor: "1", events: [] }),
      download: async () => new Uint8Array(),
    },
    sweepIdle: async () => {},
  } as unknown as BotAgents;
  const turns = new Turns({
    db,
    node,
    agents,
    dailyUsd: 1,
    dispatch: async () => {
      dispatches++;
      if (options.dispatch) return options.dispatch();
      return { ran: true, node, outcome: { ok: true, wallMs: 1, logs: [] } };
    },
    discord: async () => ({}) as DiscordRest,
    directory: { bot: async () => null, recordSent: async () => {} } as unknown as BotDirectory,
  });
  return { turns, getPolls: () => polls, getDispatches: () => dispatches };
}

async function insertTurn(id: string, leaseNode: string | null, leaseOffsetSql: string | null, state = "running") {
  await db.query(
    `insert into bot_agent_turns (id, bot, name, key, agent_id, state, budget_usd, lease_node, lease_until)
     values ($1, 'bot-turns', 'helper', 'k', 'agent-1', $2, 0.25, $3, ${leaseOffsetSql ? `now() + interval '${leaseOffsetSql}'` : "null"})`,
    [id, state, leaseNode],
  );
}

async function turnRow(id: string) {
  const { rows: [row] } = await db.query<{
    state: string;
    lease_node: string | null;
    lease_in_ms: number | null;
  }>(
    "select state, lease_node, extract(epoch from lease_until - now()) * 1000 as lease_in_ms from bot_agent_turns where id = $1",
    [id],
  );
  return row!;
}

test("createWorkerNode assigns a unique per-invocation node ID to Turns (matching BuilderDm)", async () => {
  const nodeA = createWorkerNode({ INTERNAL_SECRET: "s" }, { db, mode: "dispatch" });
  const nodeB = createWorkerNode({ INTERNAL_SECRET: "s" }, { db, mode: "dispatch" });
  try {
    assert.ok(nodeA.turns && nodeB.turns);
    assert.match(nodeA.turns.node, /^cf-worker:[0-9a-f-]{36}$/i);
    assert.match(nodeB.turns.node, /^cf-worker:[0-9a-f-]{36}$/i);
    assert.notEqual(nodeA.turns.node, nodeB.turns.node);
  } finally {
    await nodeA.close();
    await nodeB.close();
  }
});

test("Turns.runOne never steals an active turn held by another live Worker, and only honors matching expectedLeaseNode handoffs", async () => {
  await insertTurn("turn-active-1", "cf-worker:worker-a", "60 seconds");
  const workerB = makeTurns("cf-worker:worker-b");

  // No handoff token -> refused while Worker A's lease is live.
  assert.equal(await workerB.turns.runOne("turn-active-1", 5_000), "missing");
  // Wrong/stale handoff token -> also refused.
  assert.equal(await workerB.turns.runOne("turn-active-1", 5_000, "cf-worker:stale"), "missing");
  assert.equal(workerB.getPolls(), 0);
  assert.equal(workerB.getDispatches(), 0);
  assert.equal((await turnRow("turn-active-1")).lease_node, "cf-worker:worker-a");

  // Explicit handoff from Worker A -> Worker B atomically claims it, while a duplicate Worker C with the
  // same Worker A token cannot steal it once Worker B has taken ownership!
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  let startedB!: () => void;
  const bStarted = new Promise<void>((resolve) => { startedB = resolve; });
  const workerBLive = makeTurns("cf-worker:worker-b-live", {
    request: async (_agentId, turnId) => {
      startedB();
      await gateB;
      return { id: turnId, state: "done", outcome: { result: { reply: "finished", usage: { costUsd: 0 } } } } as unknown as RequestRecord;
    },
  });
  const workerC = makeTurns("cf-worker:worker-c");

  const runB = workerBLive.turns.runOne("turn-active-1", 5_000, "cf-worker:worker-a");
  await bStarted;
  assert.equal((await turnRow("turn-active-1")).lease_node, "cf-worker:worker-b-live");

  // Duplicate delivery with Worker A's handoff token arrives while Worker B is actively streaming: must be rejected!
  assert.equal(await workerC.turns.runOne("turn-active-1", 5_000, "cf-worker:worker-a"), "missing");
  assert.equal(workerC.getPolls(), 0);
  assert.equal(workerC.getDispatches(), 0);

  releaseB();
  assert.equal(await runB, "done");
  assert.equal(workerBLive.getDispatches(), 1);
  assert.equal((await turnRow("turn-active-1")).state, "delivered");
});

test("Turns.runOne reschedule preserves a full lease window and rejects stale reschedule messages after sweep takeover", async () => {
  await insertTurn("turn-resched-1", "cf-worker:starter", "30 seconds");

  // Worker A polls until its slice aborts (simulating a long turn hitting maxMs).
  const workerA = makeTurns("cf-worker:worker-a-resched", {
    request: async (_agentId, turnId, _waitS, signal) => {
      await new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { id: turnId, state: "running" } as unknown as RequestRecord;
    },
  });

  // Use the minimum 5s slice; runOne enforces Math.max(5_000, maxMs), so wait ~5s via real timer or abort fast.
  // Actually, to keep the test fast (<200ms), simulate a turn whose poll returns "running" and immediately hits signal abort:
  // Instead, test `claimSweep` + `runOne` reschedule handoff by overriding `setTimeout` via AbortSignal?
  // Even simpler: use a short maxMs test? `runOne` clamps `Math.max(5_000, maxMs)`, so let's verify with 5s (fast enough!)
  // Wait: let's run it concurrently with other assertions or just 5s — 5s is super fast and tests the real code path!
  const outcomeA = await workerA.turns.runOne("turn-resched-1", 5_000, "cf-worker:starter");
  assert.equal(outcomeA, "reschedule");

  const afterResched = await turnRow("turn-resched-1");
  assert.equal(afterResched.state, "running");
  assert.equal(afterResched.lease_node, "cf-worker:worker-a-resched");
  // Lease must be extended past 15s (full TURN_LIMITS.leaseMs = 60s), so brief queue lag >15s cannot trigger a race!
  assert.ok((afterResched.lease_in_ms ?? 0) > 45_000, `expected >45s lease after reschedule, got ${afterResched.lease_in_ms}ms`);

  // Now simulate severe queue lag (>60s): lease expires, turns_sweep claims it and hands off to Worker B.
  await db.query("update bot_agent_turns set lease_until = now() - interval '1 second' where id = 'turn-resched-1'");
  const sweeper = makeTurns("cf-worker:sweeper-1");
  const swept = await sweeper.turns.claimSweep(10);
  assert.ok(swept.running.includes("turn-resched-1"));
  assert.equal((await turnRow("turn-resched-1")).lease_node, "cf-worker:sweeper-1");

  // Worker B takes over from sweeper.
  let releaseB!: () => void;
  const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
  let startedB!: () => void;
  const bStarted = new Promise<void>((resolve) => { startedB = resolve; });
  const workerB = makeTurns("cf-worker:worker-b-after-sweep", {
    request: async (_agentId, turnId) => {
      startedB();
      await gateB;
      return { id: turnId, state: "done", outcome: { result: { reply: "from B", usage: { costUsd: 0 } } } } as unknown as RequestRecord;
    },
  });
  const runB = workerB.turns.runOne("turn-resched-1", 5_000, sweeper.turns.node);
  await bStarted;

  // Worker A's delayed reschedule message finally arrives at Worker C with `expectedLeaseNode = workerA.turns.node`:
  // MUST return "missing" and NOT double-stream!
  const workerC = makeTurns("cf-worker:worker-c-late");
  assert.equal(await workerC.turns.runOne("turn-resched-1", 5_000, workerA.turns.node), "missing");
  assert.equal(workerC.getPolls(), 0);

  releaseB();
  assert.equal(await runB, "done");
  assert.equal((await turnRow("turn-resched-1")).state, "delivered");
});

test("handleWorkerQueue propagates leaseNode from turns_sweep to agent_turn jobs", async () => {
  await insertTurn("turn-sweep-queue-1", "cf-worker:dead", "-5 seconds");
  const sent: WorkerQueueJob[] = [];
  const slowQueue: NonNullable<WorkerEnv["SLOW_QUEUE"]> = {
    async send(body) { sent.push(body); },
    async sendBatch(items) { for (const item of items) sent.push(item.body); },
  };
  const res = await handleWorkerQueue(
    {
      queue: "camel-bots-slow",
      messages: [{ id: "ts-1", timestamp: new Date(), body: { kind: "turns_sweep", limit: 10 }, attempts: 1, ack() {}, retry() {} }],
      ackAll() {},
      retryAll() {},
    },
    { INTERNAL_SECRET: "s", SLOW_QUEUE: slowQueue },
    undefined,
    { db, mode: "dispatch" },
  );
  assert.equal(res.acked, 1);
  const job = sent.find((j): j is Extract<WorkerQueueJob, { kind: "agent_turn" }> => j.kind === "agent_turn" && j.turnId === "turn-sweep-queue-1");
  assert.ok(job, "turns_sweep enqueued agent_turn job");
  assert.ok(job.leaseNode, "agent_turn job carries sweeper's unique leaseNode");
  assert.match(job.leaseNode!, /^cf-worker:[0-9a-f-]{36}$/i);
  assert.equal((await turnRow("turn-sweep-queue-1")).lease_node, job.leaseNode);
});
