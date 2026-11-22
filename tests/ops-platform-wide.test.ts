// Failing for everyone (src/ops/watcher.ts THRESHOLDS.platformWide; docs/operations/observability.md): ctx.ai and
// camel-builder turns failing across bots and owners, and many owners' bots failing at once, are platform faults,
// critical, emailed as they open, as bots' agent turns are (agent_turns, after the 2026-10-15 incident). Also ctx.ai's
// counts (AiCallStats).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { AiCallStats, CamelRunAi } from "../src/app/ai.ts";
import { botCredit } from "../src/app/credits.ts";
import { idleHeld } from "../src/app/voice.ts";
import { classOf, detect, refreshExternal, type Finding } from "../src/ops/watcher.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();
const camelRun = await fakeCamelRun();
after(() => camelRun.close());

const OWNERS = ["400000000000000001", "400000000000000002", "400000000000000003"];
await db.query("insert into users (id, name) select id, 'u' || id from unnest($1::text[]) as id", [OWNERS]);
// Three bots of three owners, and two more of the first two owners.
const BOTS = ["bw000000000000001", "bw000000000000002", "bw000000000000003", "bw000000000000004", "bw000000000000005"];
await db.query("insert into app_bots (bot, owner) select * from unnest($1::text[], $2::text[])", [BOTS, [...OWNERS, ...OWNERS.slice(0, 2)]]);

const find = async (check: string): Promise<Finding[]> => (await detect(db)).filter(finding => finding.check === check);
const events = (bot: string, failed: number, ok: number, agoMin = 0, error = "The AI request failed; try again", reason = "code") => db.query(`
  insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at)
  select $1, 1, 'message', i > $2::int, case when i > $2::int then null else $6 end, case when i > $2::int then null else $5 end, 5, 'n1', now() - make_interval(mins => $4)
  from generate_series(1, $2::int + $3::int) as i`, [bot, failed, ok, agoMin, error, reason]);

test("ctx.ai failing across bots, from each node's minute counts; a few failures in many calls aren't", async () => {
  const minute = (ok: number, failed: number, bots: string[], kinds: Record<string, number>) =>
    db.query("insert into ops_events (kind, node, detail) values ('ai_calls', 'n1', $1)", [JSON.stringify({ ok, failed, bots, kinds })]);
  await minute(1, 3, BOTS.slice(0, 2), { refused_500: 3 });
  await minute(0, 3, BOTS.slice(1, 3), { run_model_error: 3 });
  const [found] = await find("ai_calls_failing");
  assert.deepEqual([found?.severity, found && classOf(found)], ["critical", "platform_fault"]);
  assert.equal(found.summary, "ctx.ai failing: 6 of 7 calls failed in 15 min, on 3 bots of 3 owners");
  assert.deepEqual(found.detail?.kinds, { refused_500: 3, run_model_error: 3 });
  await minute(20, 0, [], {});
  assert.equal((await find("ai_calls_failing")).length, 0, "6 of 27");
  await db.query("delete from ops_events where kind = 'ai_calls'");
});

test("ctx.ai's counts: answers and failures of ours counted; a budget used or the bot's own request isn't a failure", async () => {
  const stats = new AiCallStats();
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1, stats });
  camelRun.settings.runCostUsd = 0;
  await ai.run(BOTS[0], { prompt: "hi" });
  camelRun.down("POST", /^\/v1\/runs$/, 500);
  const errors = console.error;
  console.error = () => {};
  try {
    await assert.rejects(ai.run(BOTS[1], { prompt: "hi" }), /The AI request failed/);
    camelRun.heal();
    // The bot's own mistake: never sent.
    await assert.rejects(ai.run(BOTS[1], { prompt: "", images: [{ url: "https://x.example/a.png" }] }), /images\[0\]/);
    // Its day used: camelRun's end-user credit refuses it.
    const { subject, bucket } = await botCredit(db, BOTS[2]);
    Object.assign(camelRun.credits.settings, { enabled: true, sharedAllowances: { "bot:*": 1_000_000 } });
    camelRun.endUser(subject).spent[bucket] = 1_000_000;
    await assert.rejects(ai.run(BOTS[2], { prompt: "hi" }), /This bot's owner has used today's AI budget/);
  } finally { console.error = errors; camelRun.credits.settings.enabled = false; }
  const taken = stats.take();
  assert.deepEqual(taken, { ok: 1, failed: 1, bots: [BOTS[1]], kinds: { refused_500: 1 } });
  assert.equal(stats.take(), null, "zero again");
  stats.failure(BOTS[0], "timeout");
  await stats.flush(db, "n1");
  const { rows } = await db.query("select detail from ops_events where kind = 'ai_calls'");
  assert.deepEqual(rows.map(row => row.detail), [{ ok: 0, failed: 1, bots: [BOTS[0]], kinds: { timeout: 1 } }]);
  await db.query("delete from ops_events where kind = 'ai_calls'");
});

test("many owners' bots failing at once: critical and ours, whatever each bot's own (user_fault) finding says", async () => {
  // Two failing events each (below bot_failures' 5): only the wide check sees them.
  for (const bot of BOTS.slice(0, 3)) await events(bot, 2, 1);
  const [wide] = await find("bots_failing_wide");
  assert.deepEqual([wide?.severity, wide && classOf(wide)], ["critical", "platform_fault"]);
  assert.match(wide.summary, /^3 bots of 3 owners failing at once: 6 failed events in 15 min/);
  assert.equal((await find("bot_failures")).length, 0);
  await db.query("delete from bot_events");
  // One person's two broken bots and a third bot fine: theirs, not ours.
  await events(BOTS[0], 6, 0);
  await events(BOTS[3], 6, 0);
  await events(BOTS[1], 0, 6);
  assert.equal((await find("bots_failing_wide")).length, 0);
  assert.equal((await find("bot_failures")).length, 2);
  await db.query("delete from bot_events");
});

for (const names of [["feeds", "welcome_pending", "scores"], ["'feeds'", "'welcome_pending'", "'scores'"], ["feeds1", "feeds2", "feeds3"]]) {
  test(`unrelated missing tables don't make a platform outage (${names.join(", ")})`, async () => {
    try {
      for (const [i, bot] of BOTS.slice(0, 3).entries()) await events(bot, 3, 0, 0, `Error: no such table: ${names[i]}\n    at handler (${i}:1)`);
      assert.equal((await find("bots_failing_wide")).length, 0);
    } finally { await db.query("delete from bot_events"); }
  });
}

test("schedules refused for rejoining voice calls nobody used aren't a platform outage, however many owners' bots", async () => {
  try {
    for (const bot of BOTS.slice(0, 3)) await events(bot, 3, 0, 0, `HostError: ${idleHeld("idle")}\n    at schedule (bot.js:1)`);
    assert.equal((await find("bots_failing_wide")).length, 0);
  } finally { await db.query("delete from bot_events"); }
});

test("the same host error across owners makes a platform outage", async () => {
  try {
    for (const bot of BOTS.slice(0, 3)) await events(bot, 2, 1, 0, "Storage unavailable", "host");
    const [wide] = await find("bots_failing_wide");
    assert.deepEqual([wide?.detail?.signature, wide?.detail?.signatureBots], ["storage unavailable", 3]);
  } finally { await db.query("delete from bot_events"); }
});

test("shared top errors normalize ids, numbers, quoted names and stacks; unrelated bots don't count", async () => {
  try {
    for (const [i, bot] of BOTS.slice(0, 3).entries()) {
      await events(bot, 2, 0, 0, `ctx.ai: camelRun 503 for '${bot}' request 40000000000000000${i}\n    at handler (${i}:1)`);
      await events(bot, 1, 0, 0, `no such table: own_${i}`); // Latest is not the most common error.
    }
    await events(BOTS[3], 6, 0, 0, "no such table: feeds");
    const [wide] = await find("bots_failing_wide");
    assert.deepEqual([wide?.detail?.signature, wide?.detail?.signatureBots, wide?.detail?.failed], ["ctx.ai: camelrun <n> for <name> request <n>", 3, 9]);
    assert.deepEqual((wide.detail?.top as Array<{ bot: string }>).map(row => row.bot).sort(), BOTS.slice(0, 3));
  } finally { await db.query("delete from bot_events"); }
});

for (const reasons of [["host", "host", "host"], ["host", "wall", "cpu"]]) {
  test(`mostly non-code failures count despite different text (${reasons.join(", ")})`, async () => {
    try {
      for (const [i, bot] of BOTS.slice(0, 3).entries()) {
        await events(bot, 2, 0, 0, ["Storage unavailable", "Time limit exceeded", "CPU limit exceeded"][i], reasons[i]);
        await events(bot, 1, 0, 0, `no such table: own_${i}`);
      }
      const [wide] = await find("bots_failing_wide");
      assert.deepEqual([wide?.detail?.signature, wide?.detail?.signatureBots], ["non-code failures", 3]);
    } finally { await db.query("delete from bot_events"); }
  });
}

test("a shared error still needs enough owners, and minority non-code failures don't combine unrelated bugs", async () => {
  try {
    for (const [i, bot] of BOTS.slice(0, 3).entries()) {
      await events(bot, 2, 0, 0, `no such table: own_${i}`);
      await events(bot, 1, 0, 0, "host failed", "host");
    }
    assert.equal((await find("bots_failing_wide")).length, 0);
    await db.query("delete from bot_events");
    for (const bot of BOTS.slice(0, 3)) await events(bot, 2, 0);
    await db.query("update app_bots set owner = $1 where bot = any($2)", [OWNERS[0], BOTS.slice(0, 3)]);
    assert.equal((await find("bots_failing_wide")).length, 0);
  } finally {
    await db.query("delete from bot_events");
    for (const [i, bot] of BOTS.slice(0, 3).entries()) await db.query("update app_bots set owner = $1 where bot = $2", [OWNERS[i], bot]);
  }
});

for (const baseline of ["failing", "healthy", "quiet"] as const) {
  test(`many owners' bots failing now, ${baseline} over the baseline from 24 to 2 hours ago`, async () => {
    try {
      for (const bot of BOTS.slice(0, 3)) {
        if (baseline !== "quiet") {
          for (const agoMin of [23 * 60, 12 * 60, 3 * 60]) await events(bot, baseline === "failing" ? 2 : 0, 1, agoMin);
        }
        await events(bot, 2, 1);
      }
      const found = await find("bots_failing_wide");
      assert.equal(found.length, baseline === "failing" ? 0 : 1);
      if (baseline !== "failing") {
        assert.match(found[0].summary, /^3 bots of 3 owners failing at once: 6 failed events in 15 min/);
        assert.deepEqual((found[0].detail?.top as Array<{ bot: string }>).map(row => row.bot).sort(), BOTS.slice(0, 3));
      }
    } finally { await db.query("delete from bot_events"); }
  });
}

test("many owners' bots failing for 45 minutes: an ongoing outage must not age itself out", async () => {
  try {
    for (const bot of BOTS.slice(0, 3)) {
      for (const agoMin of [23 * 60, 12 * 60, 3 * 60, 60]) await events(bot, 0, 3, agoMin);
      for (const agoMin of [45, 30, 20, 10, 0]) await events(bot, 2, 0, agoMin);
    }
    const [wide] = await find("bots_failing_wide");
    assert.equal(wide?.severity, "critical");
    assert.match(wide.summary, /^3 bots of 3 owners failing at once: 12 failed events in 15 min/);
    assert.deepEqual((wide.detail?.top as Array<{ bot: string }>).map(row => row.bot).sort(), BOTS.slice(0, 3));
  } finally { await db.query("delete from bot_events"); }
});

test("many owners' bots failing now: only newly failing bots count beside chronic failures", async () => {
  try {
    for (const agoMin of [23 * 60, 12 * 60, 3 * 60]) {
      for (const bot of BOTS.slice(0, 2)) await events(bot, 2, 1, agoMin);
      for (const bot of BOTS.slice(2)) await events(bot, 0, 3, agoMin);
    }
    for (const bot of BOTS) await events(bot, 2, 1);
    const [wide] = await find("bots_failing_wide");
    assert.match(wide.summary, /^3 bots of 3 owners failing at once: 6 failed events in 15 min/);
    assert.deepEqual((wide.detail?.top as Array<{ bot: string }>).map(row => row.bot).sort(), BOTS.slice(2));
  } finally { await db.query("delete from bot_events"); }
});

test("camel-builder failing for everyone: a critical platform fault beside the usual product signal", async () => {
  const fail = (owner: string) => db.query("insert into ops_events (kind, subject, detail) values ('builder_turn_error', $1, $2)", [owner, JSON.stringify({ ts: String(Math.random()), error: "camelRun said no" })]);
  for (const owner of OWNERS) await fail(owner);
  await fail(OWNERS[0]);
  await fail(OWNERS[1]);
  for (const owner of [...OWNERS, OWNERS[0]]) await db.query("insert into ops_events (kind, subject) values ('builder_send', $1)", [owner]);
  const found = await find("builder_turns");
  assert.deepEqual(found.map(finding => [finding.key, finding.severity, classOf(finding)]), [["builder_turns", "warn", "product_signal"], ["builder_turns:wide", "critical", "platform_fault"]]);
  // Most messages answered: the product signal alone.
  for (let i = 0; i < 8; i++) await db.query("insert into ops_events (kind, subject) values ('builder_send', $1)", [OWNERS[2]]);
  assert.deepEqual((await find("builder_turns")).map(finding => finding.key), ["builder_turns"]);
  await db.query("delete from ops_events where kind in ('builder_turn_error', 'builder_send')");
});

test("camelRun's caps seen coming (#311): definitions at 80% and 95% of the tenant's limit, read hourly, camelRun's own limit once it named one; busy-agent refusals", async () => {
  const now = new Date();
  let count = 3_900;
  const reads = { definitions: async () => count, definitionsLimit: 5_000 };
  await refreshExternal(db, reads, now);
  assert.equal((await find("camelrun_definitions")).length, 0, "78%");
  // Read hourly: a read within the hour changes nothing.
  count = 4_100;
  await refreshExternal(db, reads, new Date(now.getTime() + 60_000));
  assert.equal((await find("camelrun_definitions")).length, 0);
  await refreshExternal(db, reads, new Date(now.getTime() + 3_600_000));
  let [found] = await find("camelrun_definitions");
  assert.deepEqual([found?.key, found?.severity, found && classOf(found)], ["camelrun_definitions:80", "warn", "platform_fault"]);
  assert.match(found.summary, /4100 of the tenant's 5000 \(82%\)/);
  // camelRun said its limit is lower when it refused one: that one counts.
  await db.query("insert into ops_events (kind, subject, detail) values ('agent_definition_limit', 'b1', $1)", [JSON.stringify({ name: "x", limit: 4_200 })]);
  await refreshExternal(db, reads, new Date(now.getTime() + 7_200_000));
  [found] = await find("camelrun_definitions");
  assert.deepEqual([found?.key, found?.severity], ["camelrun_definitions:95", "critical"]);
  await db.query("delete from ops_events where kind = 'agent_definition_limit'");
  await db.query("delete from ops_state where key = 'camelrun_definitions'");

  // Retired legacy v1 definitions endpoint (410) is ignored silently without logging ops_camelrun_definitions_failed.
  const logged: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    await refreshExternal(db, { definitions: async () => { throw Object.assign(new Error("This operation is unavailable on the legacy API."), { status: 410 }); } }, now);
  } finally { console.error = origError; }
  assert.equal(logged.filter(line => line.includes("ops_camelrun_definitions_failed")).length, 0);

  assert.equal((await find("camelrun_busy_refused")).length, 0);
  await db.query("insert into ops_events (kind, subject, detail) values ('busy_agent_limit', 'b1', '{\"where\":\"bot\"}'), ('busy_agent_limit', 'u1', '{\"where\":\"builder_dm\"}')");
  [found] = await find("camelrun_busy_refused");
  assert.deepEqual([found?.severity, found && classOf(found), found?.detail?.where], ["warn", "platform_fault", ["bot", "builder_dm"]]);
  await db.query("insert into ops_events (kind, subject, detail) select 'busy_agent_limit', 'b1', '{\"where\":\"preview\"}' from generate_series(1, 8)");
  assert.equal((await find("camelrun_busy_refused"))[0]?.severity, "critical");
  await db.query("delete from ops_events where kind = 'busy_agent_limit'");
});

test("overload counts stay per-bot product signals and resolve when shedding stops", async () => {
  await db.query("insert into bot_overloads (bot, dropped) values ($1, 700), ($2, 9)", BOTS.slice(0, 2));
  const found = await find("bot_overloaded");
  assert.equal(found.length, 2);
  assert.deepEqual(found.map(f => f.detail?.dropped).sort((a, b) => Number(a) - Number(b)), [9, 700]);
  for (const f of found) {
    assert.equal(f.severity, "warn");
    assert.equal(classOf(f), "product_signal");
    assert.equal(f.key, `bot_overloaded:${f.detail?.bot}`);
  }
  await db.query("update bot_overloads set last_at = now() - interval '61 minutes'");
  assert.deepEqual(await find("bot_overloaded"), []);
});
