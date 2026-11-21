import { test } from "node:test";
import assert from "node:assert/strict";
import type { Db } from "../src/db.ts";
import type { CamelRun } from "../src/app/camelrun.ts";
import { readTranscript, transcriptInput, transcriptRow } from "../src/ops/transcripts.ts";

function fixture() {
  const audits: any[] = [];
  const reads: any[] = [];
  let agent: string | null = "agent-one";
  let failAudit = false;
  let absent = false;
  const db = { async query(sql: string, values: any[]) {
    if (sql.startsWith("insert")) { if (failAudit) throw new Error("audit offline"); audits.push(JSON.parse(values[1])); return { rows: [] }; }
    assert.match(sql, /where (u.id|b.bot) = \$1$/);
    return { rows: absent ? [] : [{ id: values[0], agent }] };
  } } as unknown as Db;
  const runtime = { async history(id: string, limit: number, _signal: AbortSignal, before = 6) {
    reads.push({ id, limit, before });
    // Deliberately exceed limit, as camelRun whole-turn pages do.
    return { entries: Array.from({ length: before }, (_, index) => ({ index, message: { role: "user", timestamp: index, content: `message ${index}` } })), next: null };
  } } as unknown as Pick<CamelRun, "history">;
  return { db, runtime, audits, reads, agent(value: string | null) { agent = value; }, failAudit() { failAudit = true; }, absent() { absent = true; } };
}
const input = (extra = {}) => transcriptInput.parse({ id: "person", reason: "investigate report", limit: 2, ...extra });

test("pagination bounds whole turns without gaps, audits identity, binds cursors to scope and current agent", async () => {
  const f = fixture();
  const first = await readTranscript(f.db, f.runtime, "builder", input(), "operator", "node");
  assert.deepEqual(first.rows.map(row => row.index), [4, 5]);
  const second = await readTranscript(f.db, f.runtime, "builder", input({ cursor: first.next_cursor }), "operator");
  assert.deepEqual(second.rows.map(row => row.index), [2, 3]);
  const last = await readTranscript(f.db, f.runtime, "builder", input({ cursor: second.next_cursor }), "operator");
  assert.deepEqual(last.rows.map(row => row.index), [0, 1]);
  assert.equal(last.next_cursor, null);
  assert.equal(first.rows[0].at, "1970-01-01T00:00:00.004Z");
  assert.equal(f.audits.length, 3);
  assert.deepEqual([f.audits[0].by, f.audits[0].reason, f.audits[0].kind], ["operator", "investigate report", "builder"]);
  assert.ok(!JSON.stringify(f.audits).includes("agent-one"));
  await assert.rejects(readTranscript(f.db, f.runtime, "manager", input({ cursor: first.next_cursor }), "operator"), /Invalid cursor/);
  await assert.rejects(readTranscript(f.db, f.runtime, "builder", input({ id: "other", cursor: first.next_cursor }), "operator"), /Invalid cursor/);
  f.agent("replacement");
  await assert.rejects(readTranscript(f.db, f.runtime, "builder", input({ cursor: first.next_cursor }), "operator"), /Invalid cursor/);
  assert.equal(f.reads.length, 3);
});

test("no history read when absent, not started, malformed cursor or audit fails; provider errors are generic", async () => {
  const f = fixture();
  f.absent();
  await assert.rejects(readTranscript(f.db, f.runtime, "manager", input(), "operator"), /No bot/);
  const g = fixture(); g.agent(null);
  assert.equal((await readTranscript(g.db, g.runtime, "manager", input(), "operator")).status, "not_started");
  assert.equal(g.reads.length, 0);
  const h = fixture();
  await assert.rejects(readTranscript(h.db, h.runtime, "builder", input({ cursor: "broken" }), "operator"), /Invalid cursor/);
  h.failAudit();
  await assert.rejects(readTranscript(h.db, h.runtime, "builder", input(), "operator"), /audit offline/);
  assert.equal(h.reads.length, 0);
  const j = fixture();
  j.runtime.history = async () => { throw new Error("provider credential = sensitive"); };
  await assert.rejects(readTranscript(j.db, j.runtime, "builder", input(), "operator"), error => String(error).includes("unavailable") && !String(error).includes("sensitive"));
  j.runtime.history = async () => null;
  assert.equal((await readTranscript(j.db, j.runtime, "builder", input(), "operator")).status, "unavailable");
});

test("projection redacts complete text before cutting and excludes hidden payloads", () => {
  const key = "ghp_" + "a".repeat(36);
  const result = transcriptRow({ index: 1, message: { role: "assistant", timestamp: NaN, content: [
    { type: "text", text: `Contact user@example.com\npassword=longsecret ${key}` },
    { type: "thinking", thinking: "PRIVATE REASONING" }, { type: "image", data: "PRIVATE IMAGE" },
    { type: "toolCall", name: "open_bot", arguments: { secret: "PRIVATE ARGUMENT" } },
  ], usage: { private: "PRIVATE USAGE" } } });
  assert.equal(result.at, null);
  assert.deepEqual(result.tools, ["open_bot"]);
  for (const secret of [key, "longsecret", "user@example.com", "PRIVATE"]) assert.ok(!JSON.stringify(result).includes(secret));
  assert.match(result.text, /\n/);
  const long = transcriptRow({ index: 0, message: { role: "user", content: "x".repeat(7990) + "\n-----BEGIN PRIVATE KEY-----\n" + "s".repeat(1000) + "\n-----END PRIVATE KEY-----" } });
  assert.ok(!long.text.includes("BEGIN"));
  assert.equal(long.truncated, true);
  assert.equal(long.text.length, 8000);
  assert.equal(transcriptRow({ index: 0, message: { role: "system", content: "PRIVATE SYSTEM" } }).text, "");
  const tool = transcriptRow({ index: 2, message: { role: "toolResult", toolName: "check_bot", isError: true, content: "PRIVATE RESULT" } });
  assert.equal(tool.text, ""); assert.equal(tool.failed, true);
});

test("schema requires a reason, bounds page sizes and refuses arbitrary agent lookup", () => {
  for (const extra of [{ reason: " " }, { limit: 0 }, { limit: 101 }, { agent: "arbitrary" }, { cursor: "x".repeat(513) }]) {
    assert.equal(transcriptInput.safeParse({ id: "user", reason: "support", ...extra }).success, false);
  }
});
