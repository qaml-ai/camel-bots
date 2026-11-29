// The counters the Node process flushed from a one-minute timer (src/app/node.ts flushStats: ctx.ai's calls, OAuth
// steps, fetch hosts, limit hits, Discord's invalid answers) have no timer on Workers: each invocation writes its own
// before `node.close()` ends the pool (WorkerNode.flushCounters, deferred in every RequestScope). Without it the
// watcher's ai_calls_failing read an `ai_calls` kind nothing wrote, and limit_hits / discord_invalid_requests /
// fetch_hosts / mcp_oauth were empty since the cutover. Mock Postgres: the SQL each flush sends is what is checked.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Db } from "../src/db.ts";
import { limitHit } from "../src/ops/limit-hits.ts";
import { noteDiscordResponse } from "../src/discord/invalid-requests.ts";
import { createWorkerNode, handleWorkerRequest, type WorkerEnv } from "../cloudflare-worker/src/index.ts";

type Written = { sql: string; params: unknown[] | undefined };

function recordingDb(written: Written[]): Db {
  const exec = async (sql: string, params?: unknown[]) => {
    written.push({ sql, params });
    if (/^select 1\b/i.test(sql.trim())) return { rows: [{ "?column?": 1 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  };
  return { query: exec, async connect() { return { query: exec, release() {} }; }, async end() {} } as unknown as Db;
}

const opsKinds = (written: Written[]) =>
  written.filter((w) => w.sql.startsWith("insert into ops_events")).map((w) => w.params?.[0] as string);

const env: WorkerEnv = { DISCORD_APPLICATION_ID: "123456789012345678", DISCORD_TOKEN: "test-token" };

describe("Workers per-invocation counter flushes", () => {
  it("flushCounters writes limit hits and Discord's invalid answers as ops events, under the deploy's node name", async () => {
    const written: Written[] = [];
    const node = createWorkerNode(env, { db: recordingDb(written) });
    assert.equal(typeof node.flushCounters, "function");
    limitHit("rate:test actions", "bot-flush-1", null, 200);
    limitHit("rate:test actions", "bot-flush-1", null, 200);
    noteDiscordResponse(401, null, "GET /channels/1", "bot-flush-1");
    await node.flushCounters!();
    const kinds = opsKinds(written);
    assert.ok(kinds.includes("limit_hits"), `limit_hits written: ${kinds.join(",")}`);
    assert.ok(kinds.includes("discord_invalid_requests"), `discord_invalid_requests written: ${kinds.join(",")}`);
    const hits = written.find((w) => w.sql.startsWith("insert into ops_events") && w.params?.[0] === "limit_hits")!;
    assert.equal(hits.params?.[3], "cf-worker");
    const detail = JSON.parse(hits.params?.[2] as string) as { hits: Array<{ limit: string; bot: string; n: number }> };
    assert.deepEqual(detail.hits.filter((h) => h.bot === "bot-flush-1"), [{ limit: "rate:test actions", bot: "bot-flush-1", owner: null, value: 200, n: 2 }]);
    const invalid = written.find((w) => w.sql.startsWith("insert into ops_events") && w.params?.[0] === "discord_invalid_requests")!;
    assert.equal((JSON.parse(invalid.params?.[2] as string) as { invalid: number }).invalid, 1);
    // Taken: a second flush with nothing new writes nothing.
    written.length = 0;
    await node.flushCounters!();
    assert.deepEqual(opsKinds(written), []);
    await node.close();
  });

  it("a request's scope flushes before the pool is closed", async () => {
    const written: Written[] = [];
    let ended = false;
    const db = recordingDb(written);
    const end = db.end.bind(db);
    db.end = async () => { ended = true; await end(); };
    limitHit("rate:test request", "bot-flush-2", null, 5);
    // The scope settles in `ctx.waitUntil` (after the response): awaited here as the runtime would.
    const promises: Promise<unknown>[] = [];
    const res = await handleWorkerRequest(new Request("https://bots.camelai.com/healthz"), env, { waitUntil(p) { promises.push(p); } }, { db });
    assert.equal(res.status, 200);
    await Promise.all(promises);
    const flushedAt = written.findIndex((w) => w.sql.startsWith("insert into ops_events") && w.params?.[0] === "limit_hits");
    assert.ok(flushedAt >= 0, "the request flushed limit_hits");
    // The pool is the test's (`options.db`), never ended by the node: what is checked is only that the flush ran.
    assert.equal(ended, false);
  });
});
