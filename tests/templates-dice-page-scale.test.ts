// A busy server's bounded kv values and page reads, plus exact counters through consecutive live events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS } from "./template-harness.ts";
import { diceRig, kvOf, ok, putKv, read, savedRolls, seededRandom, type List, type PersonRow, type RollRow } from "./templates-dice-page-rig.ts";
import { localDate } from "../templates/lib/core/index.ts";
import { parseNotation, roll, keptD20 } from "../templates/lib/dice/notation.ts";
import { keepRoll, memoryKv, readLog, readPlayers, readStats, writeSaved, type Kv } from "../templates/lib/dice/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 600_000 };

test("20,000 rolls by 2,000 people: bounded chunks, shards, values, writes and page answers", options, async () => {
  const now = Date.now(), day = localDate(now, "UTC"), start = Date.parse(`${day}T00:00:00Z`), month = day.slice(0, 7);
  const map = new Map<string, unknown>(), kv = memoryKv(map), changed = new Map<string, unknown>();
  const measured: Kv = { ...kv, async set(key, value) { changed.set(key, value); await kv.set(key, value); } };
  const saved = savedRolls(now), random = seededRandom(0x5ca1e), rollers = new Set<string>();
  await writeSaved(kv, IDS.guildA, saved);
  let biggestWrite = 0;
  for (let i = 0; i < 20_000; i++) {
    const n = i % 2000, id = String(500000000000000000n + BigInt(n)), name = `Player ${String(n).padStart(4, "0")}`;
    rollers.add(id);
    const notation = i % 3 === 0 ? saved[i % saved.length]!.dice : "d20", parsed = parseNotation(notation);
    assert.ok(!("error" in parsed));
    const rolled = roll(parsed.terms, random), face = keptD20(rolled), at = start + Math.floor((now - start) * i / 19_999);
    changed.clear();
    await keepRoll(measured, IDS.guildA, "UTC", { id, name }, { x: parsed.notation, t: rolled.total,
      ...(i % 3 === 0 ? { s: saved[i % saved.length]!.name } : {}), ...(face === 20 || face === 1 ? { f: face } : {}) }, at);
    assert.equal(changed.size, 3, "a dice roll changes one chunk, stats and one shard");
    assert.deepEqual([...changed.keys()].map(key => key.split(":")[1]).sort(), ["log", "people", "stats"]);
    biggestWrite = Math.max(biggestWrite, Buffer.byteLength(JSON.stringify([...changed])));
  }
  assert.equal(rollers.size, 2000);
  const chunks = await kv.list(`dice:log:${IDS.guildA}:`), history = await readLog(kv, IDS.guildA);
  assert.equal(history.length, 200);
  assert.deepEqual(history.map(entry => entry.i), Array.from({ length: 200 }, (_, i) => 19_999 - i));
  const lengths = chunks.map(row => (row.value as { rolls: unknown[] }).rolls.length);
  assert.ok(chunks.length <= 9 && lengths.every(n => n <= 25) && lengths.reduce((a, b) => a + b, 0) <= 225);
  const players = await readPlayers(kv, IDS.guildA, month);
  assert.ok(players.length > 25 && players.length <= 320);
  const shards = await kv.list(`dice:people:${IDS.guildA}:${month}:`);
  assert.ok(shards.length <= 16);
  assert.ok(shards.every(row => Object.keys(row.value as object).length <= 20));
  const biggest = [...map].map(([key, value]) => ({ key, bytes: Buffer.byteLength(JSON.stringify(value)) })).sort((a, b) => b.bytes - a.bytes)[0]!;
  assert.ok(biggest.bytes < 16 * 1024, `${biggest.key}: ${biggest.bytes} bytes`);
  assert.ok(biggestWrite <= 8 * 1024, `${biggestWrite} bytes changed in one roll`);
  assert.deepEqual([(await readStats(kv, IDS.guildA)).n, (await readStats(kv, IDS.guildA)).days[day]!.r], [20_000, 20_000]);

  const rig = await diceRig(undefined, undefined, pool);
  try {
    ok(await rig.command("fun pick", { options: "tea, coffee" }));
    putKv(rig, map);
    const calls: Array<[string, Record<string, unknown>]> = [
      ["overview", {}], ["rolls", { page: 1, limit: 25 }], ["rolls", { q: "Player 19", limit: 50 }],
      ...["all", "n20", "n1", "coin"].map((show): [string, Record<string, unknown>] => ["rolls", { show, limit: 50 }]),
      ["rolls", { page: 8, limit: 25 }], ["people", { page: 1, limit: 25 }], ["people", { q: "Player 19", limit: 50 }],
      ["people", { page: Math.max(1, Math.ceil(players.length / 25)), limit: 25 }],
    ];
    let slowest = { name: "", args: {} as Record<string, unknown>, ms: 0 }, largest = 0;
    for (const [name, args] of calls) {
      const began = performance.now(), result = await read(rig, name, args), ms = performance.now() - began;
      if (ms > slowest.ms) slowest = { name, args, ms };
      largest = Math.max(largest, JSON.stringify(result).length);
      assert.ok(ms < 2000, `${name} ${JSON.stringify(args)}: ${ms} ms`);
    }
    assert.equal((await read<List<RollRow>>(rig, "rolls")).total, 200);
    assert.equal((await read<List<PersonRow>>(rig, "people")).total, players.length);
    console.log(JSON.stringify({ diceScale: { rollers: rollers.size, rolls: 20_000, players: players.length, biggestValue: biggest, biggestWrite, largestAnswer: largest, slowest } }));
  } finally { rig.close(); }
});

test("50 live rolls keep exactly 50 entries and daily dice counts", options, async () => {
  const rig = await diceRig(undefined, undefined, pool);
  try {
    const before = Date.now();
    for (let i = 0; i < 50; i++) {
      const run = ok(await rig.command("fun roll", { dice: "d20" }));
      assert.deepEqual(run.logs.filter(line => line.includes("a roll wasn't kept")), []);
    }
    const stats = await readStats(kvOf(rig), IDS.guildA);
    assert.equal(stats.n, 50);
    assert.equal(Object.values(stats.days).reduce((sum, day) => sum + day.r, 0), 50);
    const today = localDate(Date.now(), "UTC");
    // Crossing midnight splits days but never loses an event.
    if (localDate(before, "UTC") === today) assert.equal(stats.days[today]!.r, 50);
    assert.equal((await readLog(kvOf(rig), IDS.guildA)).length, 50);
  } finally { rig.close(); }
});
