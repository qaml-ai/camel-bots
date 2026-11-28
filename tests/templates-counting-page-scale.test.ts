// Counting at 20,000 members: a first, a middle and the last page of both orders, literal searches, bounded names/results and timed reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { jsonValueProblem, PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { IDS, TemplateRig, type PagePerson } from "./template-harness.ts";

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
const options = { skip, timeout: 600_000 };
// A page past the end still sorts all 20,000 rows by a computed order no index serves: its statement took 597 ms in one
// CI run and 1,011 ms three times running in another, on the same main (2026-11-28). The statement budget leaves that
// room; a per-row subquery or a sort that grew with the page would still be many times over it.
const MEMBERS = 20_000, LIMIT = 25, CALL_MS = 5_000, STATEMENT_MS = 2_500;
type Counter = { user_id: string; name: string; counts: number; mistakes: number };
type Row = Counter & { id: string; place: number; avatar: string; right: number };
type List = { rows: Row[]; total: number };
type Order = "counts" | "mistakes";
type Args = Record<string, unknown>;
type Timed = { sql: string; ms: number };
type Read = { handler: string; args: Args; ms: number; wallMs: number; chars: number; statement: Timed };
const reads: Read[] = [];
let timing: Timed[] | undefined;

const counters: Counter[] = Array.from({ length: MEMBERS }, (_, n) => ({
  user_id: String(310000000000000000n + BigInt(n)),
  // Long names, JSON escapes and emoji exercise trimming and serialized length. Search remains on the stored name.
  name: `Group ${String(n % 100).padStart(2, "0")} Counter ${String(n).padStart(5, "0")} ${n % 101 === 0 ? "needle%_\\ " : ""}${n % 307 === 0 ? "x' OR 1=1 -- " : ""}`
    + `**\u202e<@${IDS.ada}>\u0007` + (n % 2 ? '"\\' : "😀").repeat(250),
  counts: n % 1000 === 0 ? 0 : n % 503 + 1,
  mistakes: n % 1000 === 0 ? 1 : n % 17,
}));

function expected(order: Order, q = "") {
  return counters.filter(row => row.name.toLowerCase().includes(q.trim().toLowerCase()))
    .sort((a, b) => b[order] - a[order] || (a.name < b.name ? -1 : a.name > b.name ? 1 : a.user_id < b.user_id ? -1 : 1));
}

/** Measure the actual database work too, as moderation's scale test does. */
function timeStatements(rig: TemplateRig) {
  const db = (rig as unknown as { store(guild: string): Record<"query" | "exec", (sql: string, params: unknown[]) => unknown> }).store(IDS.guildA);
  for (const method of ["query", "exec"] as const) {
    const real = db[method].bind(db);
    db[method] = (sql, params) => {
      const started = performance.now();
      try { return real(sql, params); } finally { timing?.push({ sql, ms: performance.now() - started }); }
    };
  }
}

async function seed() {
  const rig = await TemplateRig.start(["counting"], pool);
  const setup = await rig.command("settings");
  assert.equal(setup.outcome.ok, true, setup.outcome.error);
  const started = performance.now();
  for (let n = 0; n < counters.length; n += 1000) rig.exec(
    `insert into counting_members (guild_id, user_id, name, counts, mistakes)
      select ?, json_extract(value, '$.user_id'), json_extract(value, '$.name'), json_extract(value, '$.counts'), json_extract(value, '$.mistakes') from json_each(?)`,
    IDS.guildA, JSON.stringify(counters.slice(n, n + 1000)));
  console.log(`counting seed: ${MEMBERS} members in ${Math.round(performance.now() - started)} ms`);
  timeStatements(rig);
  return rig;
}
let seeding: Promise<TemplateRig> | undefined;
const atScale = () => seeding ??= seed();
test.after(async () => { if (seeding) (await seeding).close(); pool.close(); });

async function read<T>(rig: TemplateRig, handler: string, args: Args = {}, who: PagePerson = "owner"): Promise<T> {
  const name = `counting_${handler}`;
  const attempt = async () => {
    const timed: Timed[] = [];
    timing = timed;
    const started = performance.now();
    const run = await rig.pageAs(who, "data", name, args);
    const ms = performance.now() - started;
    timing = undefined;
    return { run, ms, statement: timed.reduce((slowest, next) => next.ms > slowest.ms ? next : slowest, { sql: "", ms: 0 }) };
  };
  let { run, ms, statement } = await attempt();
  assert.equal(run.outcome.ok, true, `${name} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}`);
  const chars = JSON.stringify(run.outcome.result).length;
  reads.push({ handler, args, ms, wallMs: run.outcome.wallMs, chars, statement });
  assert.ok(chars <= PAGE_LIMITS.resultCharacters, `${name}: ${chars} characters, maximum 64,000`);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, run.outcome.result, Infinity), null);
  assert.deepEqual([run.calls, run.actions], [[], []], `${name}: no Discord calls, including for a manager`);
  assert.ok(run.sql.every(sql => /^\s*select\b/i.test(sql)), "read-only");
  // Pool load slows any one read for a moment, so a read over budget is timed again (twice at most) and the fastest
  // counts; a read that really got many times slower stays over the budget every time.
  for (let again = 0; again < 2 && (ms >= CALL_MS || statement.ms >= STATEMENT_MS); again++) {
    const next = await attempt();
    ms = Math.min(ms, next.ms);
    if (next.statement.ms < statement.ms) statement = next.statement;
  }
  reads[reads.length - 1] = { ...reads[reads.length - 1]!, ms, statement };
  assert.ok(ms < CALL_MS, `${name} ${JSON.stringify(args)}: ${Math.round(ms)} ms`);
  assert.ok(statement.ms < STATEMENT_MS, `${Math.round(statement.ms)} ms: ${statement.sql}`);
  return run.outcome.result as T;
}

async function pages(rig: TemplateRig, order: Order, q = "", who: PagePerson = "owner") {
  const sorted = expected(order, q), last = Math.ceil(sorted.length / LIMIT);
  // The place is the real rank among everyone in this sort, also while searching.
  const ranked = expected(order);
  const seen = new Set<string>();
  // The first, a middle and the last page, and the one past the end: the size checks stay exact, the walk is short.
  for (const page of [...new Set([1, Math.max(1, Math.ceil(last / 2)), Math.max(1, last), last + 1])]) {
    const answer = await read<List>(rig, "people", { order, q, page, limit: LIMIT }, who);
    const offset = (page - 1) * LIMIT, slice = sorted.slice(offset, offset + LIMIT);
    assert.equal(answer.total, sorted.length);
    assert.deepEqual(answer.rows.map(row => [row.id, row.place]), slice.map(row => [row.user_id, ranked.indexOf(row) + 1]), `${order}, ${JSON.stringify(q)}, page ${page}`);
    if (page > last) assert.deepEqual(answer, { rows: [], total: sorted.length }, "past the end is empty, with the same total");
    for (const [index, row] of answer.rows.entries()) {
      const original = slice[index]!;
      assert.ok(!seen.has(row.id), "no member repeated across pages");
      seen.add(row.id);
      assert.equal(row.user_id, row.id);
      assert.deepEqual([row.counts, row.mistakes, row.right], [original.counts, original.mistakes, Math.floor(100 * original.counts / (original.counts + original.mistakes)) / 100]);
      assert.ok(row.name.length > 0 && row.name.length <= 80, `name is bounded: ${row.name.length}`);
      assert.doesNotMatch(row.name, /<@|<#|<t:|<\/|\d{15,}|[*`_\\]|[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
      assert.equal(row.avatar, `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(row.id) >> 22n) % 6n)}.png`);
    }
  }
}

test("the scale fixture has 20,000 members; overview counts only those with a right number and never makes a channel", options, async () => {
  const rig = await atScale();
  assert.equal(rig.query<{ n: number }>("select count(*) as n from counting_members where guild_id = ?", IDS.guildA)[0]?.n, MEMBERS);
  const overview = await read<{ people: number; setup: boolean }>(rig, "overview");
  assert.deepEqual([overview.people, overview.setup], [counters.filter(row => row.counts > 0).length, true]);
  assert.deepEqual(rig.query("select * from counting_channels"), []);
});

for (const order of ["counts", "mistakes"] as const) test(`20,000 counters: a first, a middle and the last ${order} page stay under 64,000 characters, in order, with the whole total`, options, async () => {
  await pages(await atScale(), order);
});

test("search pages in both orders: case-insensitive names, literal percent/underscore/backslash, SQL-looking text and no matches", options, async () => {
  const rig = await atScale();
  for (const order of ["counts", "mistakes"] as const) for (const q of ["gRoUp 07", "%", "_", "needle%_\\", "x' OR 1=1 --", "no such counter"]) {
    await pages(rig, order, q, "manager");
  }
});

test("default and oversized limits stop at 25; a smaller limit has its own places; even the largest valid page is empty", options, async () => {
  const rig = await atScale();
  for (const order of ["counts", "mistakes"] as const) {
    const sorted = expected(order);
    const first = await read<List>(rig, "people", { order });
    assert.deepEqual(first.rows.map(row => row.id), sorted.slice(0, LIMIT).map(row => row.user_id));
    for (const limit of [0, -1, 26, 200, 20_000]) assert.deepEqual(await read(rig, "people", { order, limit }), first);
    const second = await read<List>(rig, "people", { order, page: 2, limit: 7 });
    assert.deepEqual(second.rows.map(row => [row.id, row.place]), sorted.slice(7, 14).map((row, index) => [row.user_id, index + 8]));
    assert.deepEqual(await read(rig, "people", { order, page: Math.floor(Number.MAX_SAFE_INTEGER / 25) }), { rows: [], total: MEMBERS });
  }
});

test("the slowest read of each handler is printed, with the result size and slowest SQL statement", options, async () => {
  const rig = await atScale();
  await read(rig, "overview", {}, "manager");
  await read(rig, "people", { order: "mistakes", page: 400 }, "manager");
  const lines = ["overview", "people"].map(handler => {
    const found = reads.filter(read => read.handler === handler);
    assert.ok(found.length > 0);
    const slowest = found.reduce((a, b) => a.ms > b.ms ? a : b);
    const statement = found.reduce((a, b) => a.statement.ms > b.statement.ms ? a : b).statement;
    const largest = Math.max(...found.map(read => read.chars));
    return `counting_${handler}: slowest ${Math.round(slowest.ms)} ms (run wall ${slowest.wallMs} ms) of ${found.length} reads, ${JSON.stringify(slowest.args)}; largest ${largest}/64,000 characters; slowest SQL ${statement.ms.toFixed(1)} ms: ${statement.sql.replace(/\s+/g, " ").slice(0, 160)}`;
  });
  console.log(`counting at ${MEMBERS} members on ${hostname()}:\n  ${lines.join("\n  ")}`);
});
