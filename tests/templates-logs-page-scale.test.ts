// An hour's backlog during a raid: 5,000 entries, with the first thousand in a channel that refuses.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { PAGE } from "../templates/lib/logs/copy.ts";
import { A, B, LOG, act, bufferRows, flushRun, ok, read, rigWith, setModule, skip } from "./templates-logs-rig.ts";

const options = { skip, timeout: 300_000 };
const ROWS = 5_000;
type Query = { sql: string; params: unknown[]; rows: number; ms: number };

async function crowded() {
  const rig = await rigWith();
  setModule(rig, "logs", { logChannel: LOG, messagesChannel: A, rolesChannel: B });
  const now = Date.now();
  for (let start = 0; start < ROWS; start += 500) {
    const rows = Array.from({ length: 500 }, (_, j) => {
      const i = start + j, to = i < 1000 ? "messages" : ["messages", "joins", "roles", "server"][i % 4]!;
      const user = `3${String(i % 2000).padStart(17, "0")}`;
      const embed = to === "messages" ? {
        title: "Message deleted", color: 0xed4245, description: `Player ${i % 2000}: ${"Meet by the northern gate after this round. ".repeat(12)}`,
        fields: [{ name: "By", value: `<@${user}> Player ${i % 2000}`, inline: true }, { name: "In", value: `<#${IDS.general}>`, inline: true }],
      } : to === "joins" ? { title: "Joined", color: 0xfee75c, description: `<@${user}> Kit · account made 2 days ago` }
        : to === "roles" ? { title: "Roles changed", color: 0x5865f2, description: `<@${IDS.ada}> gave <@${user}> **Event host**.` }
          : { title: "Channel created", color: 0x99aab5, description: `Channel created. raid-planning-${i}, by <@${IDS.ada}>.` };
      return { id: i + 1, data: JSON.stringify({ to, embed }), at: now - 40 * 60_000 + i * 100 };
    });
    rig.exec("insert into logs_buffer (guild_id, id, data, at) select ?, json_extract(value, '$.id'), json_extract(value, '$.data'), json_extract(value, '$.at') from json_each(?)", IDS.guildA, JSON.stringify(rows));
  }
  rig.exec("insert into core_timers (module, guild, kind, key, data, due) values ('logs', ?, 'flush', ?, '{}', ?)", IDS.guildA, IDS.guildA, now + 5000);
  rig.alarms.set("core:timer", now + 5000);
  const queries: Query[] = [];
  // The harness records SQL text. This also records the bound limit, rows returned and statement time.
  const db = (rig as unknown as { store(guild: string): { query(sql: string, params: unknown[]): unknown[] } }).store(IDS.guildA);
  const real = db.query.bind(db);
  db.query = (sql, params) => {
    const started = performance.now(), rows = real(sql, params);
    queries.push({ sql, params, rows: rows.length, ms: performance.now() - started });
    return rows;
  };
  return { rig, queries };
}
const reads: Array<{ who: string; ms: number; chars: number; statementMs: number }> = [];
test.after(() => {
  if (reads.length) console.log(`logs_overview on ${hostname()}: slowest read ${Math.max(...reads.map(read => read.ms)).toFixed(1)} ms; slowest SQL read ${Math.max(...reads.map(read => read.statementMs)).toFixed(1)} ms`);
});
const buffers = (queries: Query[]) => queries.filter(query => /^select id, data from logs_buffer/i.test(query.sql));
function bounded(queries: Query[]) {
  const batches = buffers(queries);
  assert.ok(batches.length > 0 && batches.length <= 5, `${batches.length} buffer reads`);
  for (const query of batches) {
    assert.equal(query.params.at(-1), 50, query.sql);
    assert.ok(query.rows <= 50);
    assert.match(query.sql, /where guild_id = \?/);
  }
}
const waitingMessages = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from logs_buffer where json_extract(data, '$.to') = 'messages'")[0]!.n;

test("5,000 real-shaped entries keep the overview below 64,000 characters with SQL-only reads, timed for owner and manager", options, async () => {
  const { rig, queries } = await crowded();
  try {
    assert.equal(bufferRows(rig), ROWS);
    for (const who of ["owner", "manager", "owner", "manager"] as const) {
      queries.length = 0;
      const started = performance.now(), overview = await read(rig, {}, who), ms = performance.now() - started;
      const chars = JSON.stringify(overview).length, statementMs = Math.max(0, ...queries.map(query => query.ms));
      reads.push({ who, ms, chars, statementMs });
      console.log(`logs_overview ${who}: ${ms.toFixed(1)} ms, ${chars} characters, ${queries.length} SQL reads`);
      assert.equal(overview.waiting, ROWS);
      assert.equal(overview.waiting_line, PAGE.waiting(ROWS, "40 minutes ago"));
      assert.ok(chars < 64_000, `${chars} characters`);
      assert.ok(ms < 5000, `${ms} ms`);
      assert.ok(statementMs < 1000, `${statementMs} ms`);
      assert.deepEqual(buffers(queries), [], "no buffered content is read");
    }
  } finally { rig.close(); }
});

test("one flush reads at most five batches of fifty, retains the refusing channel and progresses past its first thousand rows", options, async () => {
  const { rig, queries } = await crowded();
  try {
    const stuck = waitingMessages(rig);
    rig.refuse.set(A, "Missing Permissions (50013)");
    queries.length = 0;
    const run = await flushRun(rig);
    bounded(queries);
    const posted = run.actions.filter(action => action.type === "send");
    assert.ok(posted.length > 0);
    assert.ok(posted.every(action => action.channel !== A));
    const left = bufferRows(rig);
    assert.ok(left < ROWS && ROWS - left <= 250, `${ROWS - left} entries progressed`);
    assert.equal(waitingMessages(rig), stuck);
    assert.deepEqual(rig.query("select purpose, channel_id from core_problems"), [{ purpose: "log-messages", channel_id: A }]);
  } finally { rig.close(); }
});

test("Post them now sends a bounded batch, says the rest follow in a moment and leaves a timer that continues", options, async () => {
  const { rig, queries } = await crowded();
  try {
    const run = await act(rig, "post", { action: "now" });
    ok(run);
    bounded(queries);
    const left = bufferRows(rig), posted = ROWS - left;
    assert.ok(posted > 0 && posted <= 250);
    assert.deepEqual(run.outcome.result, { done: PAGE.postedMore(posted) });
    assert.match((run.outcome.result as { done: string }).done, /The rest follow in a moment\.$/);
    assert.equal(rig.query("select * from core_timers where module = 'logs' and kind = 'flush'").length, 1);
    assert.ok(rig.alarms.has("core:timer"));
    queries.length = 0;
    await flushRun(rig);
    bounded(queries);
    assert.ok(bufferRows(rig) < left, "the timer continues the backlog");
  } finally { rig.close(); }
});
