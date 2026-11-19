// Character's page at server scale: 5,000 people, 200 conversations and 37,500 notes, written in three CTE inserts.
// Reads stay small and bounded. One press forgets a whole server without touching B or DMs in either storage mode;
// the 125,000-note case keeps the real SQL guard and logs its outcome, so a guard refusal is visible rather than hidden.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { act, characterRig, noteRows, notes, ok, person, read, ready, readyDms, revisions, skip, type Storage } from "./templates-character-page-rig.ts";
import { PAGE } from "../templates/lib/character/copy.ts";
import { DAY, utcDay } from "../templates/lib/character/store.ts";
import { DEFAULT_LIMITS } from "../src/storage/local-db.ts";

const options = { skip, timeout: 600_000 }, PEOPLE = 5_000, NOTES = 25, CONVOS = 200;
const memberId = (n: number) => `500000000000${String(n).padStart(6, "0")}`;
const kept = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from character_notes where guild_id = ?", IDS.guildA)[0]!.n;

async function seed(storage: Storage, remembered = 1_500) {
  const rig = await characterRig(storage);
  try {
    await ready(rig); await ready(rig, IDS.guildB); await readyDms(rig);
    const now = Date.now();
    rig.execIn(IDS.guildA, `with recursive people(n) as (select 0 union all select n + 1 from people where n + 1 < ?)
      insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, memory_off)
      select ?, '500000000000' || printf('%06d', n), ?, ? - ((n % 30) + 0.5) * ?, 1 + n % 140, ?, n % 17 = 0 from people`,
    PEOPLE, IDS.guildA, now - 180 * DAY, now, DAY, utcDay(now));
    rig.execIn(IDS.guildA, `with recursive people(n) as (select 0 union all select n + 1 from people where n + 1 < ?),
      notes(i) as (select 1 union all select i + 1 from notes where i < ?)
      insert into character_notes (guild_id, user_id, id, text, at)
      select ?, '500000000000' || printf('%06d', n), i, 'Likes tea ' || i, ? - n * 1000 - i from people cross join notes`,
    remembered, NOTES, IDS.guildA, now);
    rig.execIn(IDS.guildA, `with recursive convos(n) as (select 0 union all select n + 1 from convos where n + 1 < ?)
      insert into character_convos (guild_id, key, channel_id, started_at, used_at)
      select ?, 'c:200000000000' || printf('%06d', n), '200000000000' || printf('%06d', n), ?, ? from convos`, CONVOS, IDS.guildA, now - DAY, now);
    for (const guild of [IDS.guildB, null]) {
      notes(rig, guild, memberId(0), [guild ? "Only in B" : "Only in DMs"], now);
      person(rig, guild, memberId(0), { first_at: now - DAY, last_at: now });
    }
    assert.equal(kept(rig), remembered * NOTES);
    return { rig, remembered };
  } catch (error) { rig.close(); throw error; }
}

test("5,000 people and 37,500 notes: every page read stays below 64,000 characters and two seconds", options, async () => {
  const { rig, remembered } = await seed("server");
  try {
    const beforeB = noteRows(rig, IDS.guildB), beforeDm = noteRows(rig, null);
    const times: Array<{ name: string; args: Record<string, unknown>; ms: number; characters: number }> = [];
    const measure = async (name: string, args: Record<string, unknown> = {}) => {
      const start = performance.now(), answer = await read(rig, name, args), ms = performance.now() - start;
      const characters = JSON.stringify(answer).length;
      times.push({ name, args, ms, characters });
      assert.ok(characters < 64_000, `${name}: ${characters} characters`);
      return answer;
    };
    const overview = await measure("overview");
    assert.deepEqual([overview.notes_kept, overview.people_kept], [37_500, 1_500]);
    assert.equal(overview.people_week, Array.from({ length: PEOPLE }, (_, n) => n).filter(n => n % 30 < 7).length);
    for (const page of [1, 30, Math.ceil(remembered / 25)]) {
      const answer = await measure("people", { page, limit: 25 });
      assert.equal(answer.total, remembered); assert.equal(answer.rows.length, 25);
      assert.ok(answer.rows.every((row: { notes: number }) => row.notes === NOTES));
    }
    const off = await measure("people", { show: "off", limit: 50 });
    assert.equal(off.total, Math.ceil(PEOPLE / 17)); assert.equal(off.rows.length, 50);
    assert.ok(off.rows.every((row: { memory: string }) => row.memory === PAGE.offForThem));
    const offSecond = await measure("people", { show: "off", page: 2, limit: 50 });
    assert.equal(offSecond.total, off.total); assert.equal(offSecond.rows.length, 50);
    assert.ok(offSecond.rows.every((row: { memory: string }) => row.memory === PAGE.offForThem));
    const firstIds = new Set(off.rows.map((row: { id: string }) => row.id));
    assert.ok(offSecond.rows.every((row: { id: string }) => !firstIds.has(row.id)));
    const detail = await measure("person", { member: memberId(0) });
    assert.deepEqual([detail.notes, detail.memory_off], [25, true]);
    console.log(JSON.stringify({ characterPageScale: { people: PEOPLE, notes: remembered * NOTES, conversations: CONVOS, reads: times } }));
    assert.ok(Math.max(...times.map(time => time.ms)) < 2_000, JSON.stringify(times));
    assert.equal(kept(rig), 37_500);
    assert.deepEqual(noteRows(rig, IDS.guildB), beforeB); assert.deepEqual(noteRows(rig, null), beforeDm);
  } finally { rig.close(); }
});

for (const storage of ["server", "bot"] as const) test(`forget 37,500 notes in one press, preserving B and DM notes: ${storage}`, options, async () => {
  const { rig } = await seed(storage);
  try {
    const beforeB = noteRows(rig, IDS.guildB), beforeDm = noteRows(rig, null), start = performance.now();
    const run = await act(rig, "forget", { scope: "server", count: 37_500 });
    console.log(JSON.stringify({ characterForgetScale: { storage, notes: 37_500, ms: performance.now() - start,
      ok: run.outcome.ok, reason: run.outcome.reason, error: run.outcome.error } }));
    ok(run);
    assert.deepEqual(run.outcome.result, { done: PAGE.forgotServer(37_500, 1_500) });
    assert.equal(kept(rig), 0);
    assert.deepEqual(noteRows(rig, IDS.guildB), beforeB); assert.deepEqual(noteRows(rig, null), beforeDm);
    assert.equal(revisions(rig, IDS.guildB)[0]!.notes_rev, 0);
    assert.equal(revisions(rig, null)[0]!.notes_rev, storage === "bot" ? 1 : 0);
    const revisionsA = rig.query<{ n: number }>("select count(*) as n from character_people where guild_id = ? and notes_rev = 1", IDS.guildA)[0]!.n;
    assert.equal(revisionsA, 1_500);
  } finally { rig.close(); }
});

test("the worst case: 125,000 notes across 5,000 people forgotten in one press with the real SQL guard", options, async () => {
  const { rig } = await seed("server", PEOPLE);
  try {
    const beforeB = noteRows(rig, IDS.guildB), beforeDm = noteRows(rig, null), start = performance.now();
    const run = await act(rig, "forget", { scope: "server", count: PEOPLE * NOTES });
    console.log(JSON.stringify({ characterForgetWorst: { people: PEOPLE, notes: PEOPLE * NOTES, ms: performance.now() - start,
      statementMs: DEFAULT_LIMITS.statementMs, maxEventBytes: DEFAULT_LIMITS.maxEventBytes,
      ok: run.outcome.ok, reason: run.outcome.reason, error: run.outcome.error, remaining: kept(rig) } }));
    ok(run);
    assert.deepEqual(run.outcome.result, { done: PAGE.forgotServer(125_000, PEOPLE) });
    assert.equal(kept(rig), 0);
    assert.deepEqual(noteRows(rig, IDS.guildB), beforeB); assert.deepEqual(noteRows(rig, null), beforeDm);
  } finally { rig.close(); }
});
