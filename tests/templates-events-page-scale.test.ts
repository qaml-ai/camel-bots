// The real cap: fifty upcoming events, 500 answers apiece, and 200 recent past events. Inserts are bulk transactions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { type PagePerson } from "./template-harness.ts";
import { CY, DAY, G, HERE, HOUR, MINUTE, answered, call, channelId, future, insertEvent, read, skip, start, type Args } from "./templates-events-rig.ts";

const options = { skip, timeout: 600_000 };
const EVENTS = 50, PEOPLE = 500, PAST = 200, CALL_MS = 10_000;
const memberId = (n: number) => String(500000000000000000n + BigInt(n));
const nameOf = (n: number) => `${String(n).padStart(3, "0")} ${n % 2 ? "🐫音楽".repeat(7) : '"\\'.repeat(14)}`;
const measurements: Array<{ handler: string; args: Args; who: PagePerson; ms: number; chars: number }> = [];

async function makeWorld() {
  const rig = await start(), at = future(), now = Date.now();
  try {
    const first = insertEvent(rig, 1, { starts_at: at, ends_at: at + HOUR, spots: PEOPLE, title: "Upcoming 001 %_ \\ " + '"\\'.repeat(35), details: '"\\'.repeat(500), place: "🐫".repeat(50) });
    // A JSON array is inserted in one transaction, just as the module writes each complete EventRow.
    const rows = Array.from({ length: EVENTS - 1 + PAST }, (_, i) => {
      const id = i + 2, past = id > EVENTS, n = id - EVENTS;
      const starts = past ? now - (n + 2) * HOUR : at + id * MINUTE;
      return {
        ...first, id, series_id: id, message_id: String(800000000000000000n + BigInt(id)),
        channel_id: past || id % 10 === 1 ? HERE : channelId(id % 10),
        title: `${past ? "Past" : "Upcoming"} ${String(id).padStart(3, "0")} ${id % 3 === 0 ? "%_ \\ " : ""}` + (id % 2 ? "🐫".repeat(35) : '"\\'.repeat(35)),
        starts_at: starts, ends_at: starts + HOUR, next_step: past ? null : "r1", next_at: past ? null : starts - 30 * MINUTE,
        state: past ? n % 2 ? "ended" : "cancelled" : "scheduled",
      };
    });
    const columns = Object.keys(first);
    rig.exec(`insert into events_events (${columns.join(", ")}) select ${columns.map(k => `json_extract(value, '$.${k}')`).join(", ")} from json_each(?)`, JSON.stringify(rows));
    const people = Array.from({ length: PEOPLE }, (_, n) => ({ id: memberId(n), name: nameOf(n), at: now - HOUR + n }));
    rig.exec(`insert into events_rsvps (guild_id, event_id, user_id, name, status, at, went)
      select e.guild_id, e.id, json_extract(p.value, '$.id'), json_extract(p.value, '$.name'), 'going', json_extract(p.value, '$.at'), 1
      from events_events e cross join json_each(?) p where e.guild_id = ? and e.id <= ?`, JSON.stringify(people), G, EVENTS);
    return { rig, at, now };
  } catch (error) { rig.close(); throw error; }
}
let seeded: ReturnType<typeof makeWorld> | undefined;
const world = () => seeded ??= makeWorld();
test.after(async () => { if (seeded) (await seeded).rig.close(); });

async function measured(handler: string, args: Args = {}, who: PagePerson = "owner") {
  const { rig } = await world(), begin = performance.now(), reply = await read(rig, handler, args, who);
  const ms = performance.now() - begin, answer = answered(reply), chars = JSON.stringify(answer).length;
  measurements.push({ handler, args, who, ms, chars });
  assert.ok(chars < 64_000 && chars < PAGE_LIMITS.resultCharacters, `${handler} ${JSON.stringify(args)}: ${chars} characters`);
  assert.ok(ms < CALL_MS, `${handler} ${JSON.stringify(args)}: ${ms.toFixed(1)} ms`);
  return { reply, answer };
}

test("the seed has fifty upcoming events with 500 answers each and 200 events in the last thirty days", options, async () => {
  const { rig, now } = await world();
  assert.deepEqual(rig.query("select count(*) as n from events_events where state = 'scheduled'"), [{ n: EVENTS }]);
  assert.deepEqual(rig.query("select min(n) as least, max(n) as most, sum(n) as total from (select count(*) as n from events_rsvps group by event_id)"), [{ least: PEOPLE, most: PEOPLE, total: EVENTS * PEOPLE }]);
  assert.deepEqual(rig.query("select count(*) as n from events_events where state in ('ended', 'cancelled') and ends_at between ? and ?", now - 30 * DAY, now), [{ n: PAST }]);
  assert.equal(rig.query("select distinct channel_id from events_events where state = 'scheduled'").length, 10);
});

test("every list page, search and filter stays below 64000 characters with exact totals", options, async () => {
  const { rig } = await world();
  for (const who of ["owner", "member"] as const) {
    // A member's rows come from the first three channels checked, so their total is smaller.
    const all: number[] = [], seen = who === "owner" ? EVENTS : 15;
    for (let page = 1; page <= 5; page++) {
      const { answer } = await measured("list", { view: "upcoming", page, limit: 12 }, who);
      assert.equal(answer.total, seen); all.push(...answer.rows.map((r: any) => r.id));
    }
    assert.equal(all.length, seen);
    assert.deepEqual(all, [...all].sort((a, b) => a - b));
    // Largest allowed input is clamped to the upcoming page's 25.
    for (const page of [1, 2, 3]) {
      const { answer } = await measured("list", { view: "upcoming", page, limit: 50 }, who);
      assert.equal(answer.rows.length, who === "owner" ? (page < 3 ? 25 : 0) : (page === 1 ? 15 : 0)); assert.equal(answer.total, seen);
    }
  }
  for (const filter of [{}, { show: "ended" }, { show: "cancelled" }, { q: "%" }, { q: "_" }, { q: "\\" }, { q: "%_ \\" }, { show: "ended", q: "PAST 06" }]) {
    const expected = rig.query<{ id: number; title: string; state: string }>("select id, title, state from events_events where state in ('ended', 'cancelled') order by ends_at desc, id desc")
      .filter(r => (!filter.show || r.state === filter.show) && (!filter.q || r.title.toLowerCase().includes(filter.q.toLowerCase()))).map(r => r.id);
    const seen: number[] = [];
    for (let page = 1; page <= Math.ceil(expected.length / 50) + 1; page++) {
      const { answer } = await measured("list", { view: "past", ...filter, page, limit: 50 });
      assert.equal(answer.total, expected.length); seen.push(...answer.rows.map((r: any) => r.id));
    }
    assert.deepEqual(seen, expected, JSON.stringify(filter));
  }
  const { answer: overview } = await measured("overview");
  assert.deepEqual([overview.coming, overview.going, overview.waiting], [EVENTS, EVENTS * PEOPLE, 0]);
  await measured("preview");
});

test("people pages through all 500 names and avatars, with total 500 on every page, inside the result limit", options, async () => {
  const rows: any[] = [];
  for (let page = 1; page <= PEOPLE / 50; page++) {
    const { answer } = await measured("people", { event: 1, page, limit: 50 });
    assert.equal(answer.total, PEOPLE); assert.equal(answer.rows.length, 50);
    rows.push(...answer.rows);
  }
  assert.deepEqual(rows.map(r => r.id), Array.from({ length: PEOPLE }, (_, n) => memberId(n)));
  for (const [n, row] of rows.entries()) {
    assert.equal(row.name, nameOf(n)); assert.equal(row.status, "Going"); assert.match(row.avatar, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/);
  }
  assert.deepEqual((await measured("people", { event: 1, page: 11, limit: 50 })).answer, { rows: [], total: PEOPLE });
});

test("a member's fifty events in ten channels cost only three channel permission reads", options, async () => {
  for (const page of [1, 2]) {
    const { reply, answer } = await measured("list", { view: "upcoming", page, limit: 25 }, "member");
    assert.equal(answer.total, 15);
    const calls = reply.run.calls.filter(c => c.method === "memberPermissions" && typeof c.args[2] === "string");
    assert.equal(calls.length, 3); assert.equal(new Set(calls.map(c => c.args[2])).size, 3);
  }
});

test("a signup on a full 500-person card works and puts the caller first in the queue", options, async () => {
  // A separate world keeps read totals independent of test order and of a failed people assertion.
  const { rig } = await makeWorld();
  try {
    const reply = await call(rig, "signup", { event: 1, status: "going" }, "member");
    assert.equal(answered(reply).done, "It's full, so you're on the waiting list, number 1. If a spot opens up, you're in and I'll ping you.");
    assert.deepEqual(rig.query("select status, went from events_rsvps where event_id = 1 and user_id = ?", CY.id), [{ status: "waiting", went: 0 }]);
    // The seeded card is not one the bot posted, so the preview host refuses the edit; the card edit itself is tried on twin rigs in the acts file.
    assert.ok(reply.run.calls.some(c => c.method === "edit"));
    assert.deepEqual(rig.query("select * from events_probe"), []);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from events_rsvps where event_id = 1 and status = 'going'")[0]!.n, PEOPLE);
  } finally { rig.close(); }
});

test("the slowest read of each handler is printed and stays within a generous bound", options, async () => {
  // Measure each here as well, so this guard still covers all handlers if another test fails early.
  for (const [handler, args] of [["overview", {}], ["list", { view: "past", limit: 50 }], ["people", { event: 1, limit: 50 }], ["preview", {}]] as Array<[string, Args]>) await measured(handler, args);
  const lines = ["overview", "list", "people", "preview"].map(handler => {
    const reads = measurements.filter(m => m.handler === handler), slowest = reads.reduce((a, b) => a.ms > b.ms ? a : b);
    return `${handler}: ${slowest.ms.toFixed(1)} ms; largest ${Math.max(...reads.map(m => m.chars))} characters; ${reads.length} reads`;
  });
  console.log(`events page on ${hostname()} (50 events, 25000 signups, 200 past):\n${lines.join("\n")}`);
  for (const read of measurements) assert.ok(read.ms < CALL_MS, `${read.handler}: ${read.ms} ms`);
});
