// Expected pages and chart buckets come from the input records, independently of the handler's SQL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { IDS, TemplateRig } from "./template-harness.ts";
import { DAY, discord, markup, open, options, read, type Args } from "./templates-welcome-page-rig.ts";

const groups = ["welcomed", "hidden", "waiting", "quiet", "left"] as const;
type Group = typeof groups[number];
type Join = { id: string; name: string; group: Group; joined: number; welcomed: number | null; left: number | null };
function seed(rig: TemplateRig) {
  const now = Date.now();
  const start = Math.floor(now / DAY) * DAY - 6 * DAY;
  const withinDay = Math.min(now % DAY, DAY / 2);
  const rows: Join[] = [];
  for (let i = 0; i < 5000; i++) {
    const id = String(300000000000100000n + BigInt(i));
    const group = groups[i % groups.length]!;
    const day = i % 7;
    // Stay in the chosen UTC day. Tied join times exercise the user-id tiebreaker too.
    const joined = start + day * DAY + Math.max(0, withinDay - Math.floor(i / 21));
    const prefix = i % 9 === 0 ? "Find%_Me" : "Member";
    const hostile = i % 11 === 0 ? "<@123456789012345678>\u202e<#123456789012345679>\u2067" : "";
    const name = `${prefix} ${i} ${hostile}`.padEnd(100, "x");
    rows.push({ id, name, group, joined, welcomed: ["welcomed", "hidden", "left"].includes(group) ? joined : null,
      left: group === "left" ? Math.min(now, joined + 15 * 60_000) : null });
  }
  // One ordinary SQLite write per chunk, well inside the host's argument budget.
  for (let i = 0; i < rows.length; i += 100) {
    rig.exec(`insert into welcome_joins (guild_id, user_id, name, state, joined_at, welcomed_at, left_at)
      select ?, json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.group'),
        json_extract(value, '$.joined'), json_extract(value, '$.welcomed'), json_extract(value, '$.left') from json_each(?)`,
      IDS.guildA, JSON.stringify(rows.slice(i, i + 100)));
  }
  return rows.sort((a, b) => b.joined - a.joined || b.id.localeCompare(a.id));
}
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

test("5,000 joins in seven days give the right counts, chart, searches and bounded pages for every filter", options, async t => {
  discord(t);
  const rig = await open(t);
  const rows = seed(rig);
  let slowest = { ms: 0, name: "" }, largest = 0;
  async function timed(name: string, args: Args = {}) {
    const start = performance.now();
    const answer = await read(rig, name, args);
    const ms = performance.now() - start, chars = JSON.stringify(answer).length;
    if (ms > slowest.ms) slowest = { ms, name: `${name} ${JSON.stringify(args)}` };
    largest = Math.max(largest, chars);
    assert.ok(chars < 64_000 && chars <= PAGE_LIMITS.resultCharacters, `${name}: ${chars} JSON characters`);
    return answer;
  }
  const o = await timed("overview");
  assert.deepEqual([o.joined, o.welcomed, o.left, o.waiting, o.hidden], [5000, 3000, 1000, 1000, 1000]);
  assert.doesNotMatch(JSON.stringify(o), markup);
  assert.equal(o.days.length, 7);
  const firstDay = Date.parse(o.days[0].id);
  // If the run crosses midnight, the oldest chart day can roll out while the seven-day rolling count still includes it.
  assert.ok([iso(Date.now() - 6 * DAY), iso(Date.now() - 7 * DAY)].includes(o.days[0].id));
  for (const [i, day] of o.days.entries()) {
    const start = firstDay + i * DAY, end = start + DAY;
    assert.deepEqual(day, { day: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(start), id: iso(start),
      joined: rows.filter(row => row.joined >= start && row.joined < end).length,
      left: rows.filter(row => row.left !== null && row.left >= start && row.left < end).length });
  }

  for (const show of ["all", "welcomed", "hidden", "waiting", "left"] as const) {
    const group = rows.filter(row => show === "all" || row.group === show || show === "waiting" && row.group === "quiet");
    for (const q of ["", "fInD%_mE", "no matching person"]) {
      const matching = group.filter(row => row.name.toLowerCase().includes(q.toLowerCase()));
      const last = Math.max(1, Math.ceil(matching.length / 25));
      for (const page of new Set([1, 2, Math.ceil(last / 2), last, last + 1])) {
        const answer = await timed("people", { show, q, page, limit: 200 });
        const expected = matching.slice((page - 1) * 25, page * 25);
        assert.equal(answer.total, matching.length);
        assert.deepEqual(answer.rows.map((r: { id: string }) => r.id), expected.map(row => row.id));
        for (const [i, row] of answer.rows.entries()) {
          assert.equal(row.can_name, expected[i]!.group === "hidden");
          assert.equal(row.user_id, expected[i]!.id);
          assert.ok(row.name.length > 0 && row.name.length <= 100);
          // Row ids drive button arguments. Only the name, status and role text are displayed.
          for (const text of [row.name, row.status, row.roles_line]) assert.doesNotMatch(text, markup);
        }
      }
    }
  }
  t.diagnostic(`Slowest read: ${slowest.name}, ${Math.ceil(slowest.ms)} ms. Largest answer: ${largest} characters.`);
  assert.ok(slowest.ms < 10_000, `${slowest.name}: ${Math.ceil(slowest.ms)} ms`);
});
