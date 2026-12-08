// Self-healing bots, phase 1 in shadow mode (src/ops/healer.ts; docs/operations/self-heal.md): the mode, the scheduler's
// rules and budget caps, the heal worker's prompt, a fix's diff, the replay's verdict, the replay harness on v8-exec (a
// real validation failure reproducing and a fix passing), the `failures` tool's safe inputs, and whole attempts on
// Postgres with the heal worker faked (camelRun's run, and the edits it leaves in its scratch copy).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleBot, BundleError, LocalWorkerdExec, workerdAvailable } from "../src/runtime/index.ts";
import { diffFiles, failureSignature, healMode, healVerdict, HEAL_LIMITS, type ReplayRun } from "../src/ops/heal-verdict.ts";
import { eventOf, replayEvents } from "../src/ops/heal-replay.ts";
import { Healer, dayHasRoom, healPrompt, pickCandidates, type HealerOptions } from "../src/ops/healer.ts";
import { capturePayload, failureGroups, healAttempts, healAttempt, pruneHealAttempts, safeInput, type HealCandidate } from "../src/ops/heal.ts";
import { healAttemptReport, healAttemptsReport } from "../src/ops/heal-report.ts";
import { detect } from "../src/ops/watcher.ts";
import { opsHandler } from "../src/ops/api.ts";
import type { CommandEvent, InteractionEvent, MessageEvent, ScheduleEvent } from "../src/types.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

// Before any test is defined: the runner starts the ones defined while this file is still awaiting.
const { pool: pgPool } = await testDatabase();
const db = pgPool();
after(async () => { await db.end().catch(() => {}); });

const skip = !workerdAvailable() && !process.env.CI && "workerd is not ready (npm run build:workerd)";
const pool = new LocalWorkerdExec();
after(async () => { pool.close(); });

test("HEAL_MODE: off by default, shadow when asked, anything else refused", () => {
  assert.equal(healMode(undefined), "off");
  assert.equal(healMode(""), "off");
  assert.equal(healMode(" shadow "), "shadow");
  assert.equal(healMode("on"), "on");
  assert.throws(() => healMode("yes"), /HEAL_MODE/);
});

const candidate = (bot: string, kind: string, example: string, more: Partial<HealCandidate> = {}): HealCandidate => ({
  bot, name: bot, owner: "u", ownerName: "u", kind, class: kind.split(":")[0] as HealCandidate["class"], version: 3, liveVersion: 3, count: 4, captured: 4,
  lastAt: new Date().toISOString(), example, ownerIdleMin: 60, eligible: true, reasons: [], eventIds: ["1", "2"], ...more,
});
const FIELD = "Error: invalid message: embeds[0].fields[9].value must be 1 to 1024 characters";

test("failureSignature: the same failure on another version or with other numbers is the same; another bot, kind or text isn't", () => {
  const one = failureSignature("b1", "validation:invalid_message", FIELD);
  assert.equal(one, failureSignature("b1", "validation:invalid_message", FIELD.replace("fields[9]", "fields[3]")));
  assert.equal(one, failureSignature("b1", "validation:invalid_message", `${FIELD}\n    at command (bot.js:12:9)`));
  assert.notEqual(one, failureSignature("b2", "validation:invalid_message", FIELD));
  assert.notEqual(one, failureSignature("b1", "validation:invalid_message", "Error: invalid message: content is 2100 characters; the limit is 2000"));
});

test("pickCandidates: eligible ones only, a signature once ever, a bot once a day, perRound at most", () => {
  const list = [
    candidate("b-busy", "validation:ephemeral", "x", { eligible: false, reasons: ["owner active 5 min ago (< 30)"] }),
    candidate("b1", "validation:invalid_message", FIELD),
    candidate("b1", "ai_timeout:ai_wall", "Time limit exceeded: the event took over 30000 ms while ai was still running"),
    candidate("b2", "validation:emoji", "Error: invalid message: layout[0].emoji must be a unicode emoji"),
    candidate("b3", "validation:ephemeral", "Error: invalid message: ephemeral is only for replies to commands and interactions"),
  ];
  // b1's two failures: only the first this round (a bot once a day).
  assert.deepEqual(pickCandidates(list, new Set(), new Set(), 5).map(pick => `${pick.candidate.bot} ${pick.candidate.kind}`),
    ["b1 validation:invalid_message", "b2 validation:emoji", "b3 validation:ephemeral"]);
  assert.deepEqual(pickCandidates(list, new Set(), new Set()).map(pick => pick.candidate.bot), ["b1"], "one a round by default");
  // b1's field failure was tried (on an earlier version, with another index): its timeout is next, but b1 was attempted today.
  const tried = new Set([`b1\n${failureSignature("b1", "validation:invalid_message", FIELD.replace("9", "4"))}`]);
  assert.deepEqual(pickCandidates(list, tried, new Set(["b1"]), 5).map(pick => pick.candidate.bot), ["b2", "b3"]);
  assert.deepEqual(pickCandidates(list, tried, new Set(), 5).map(pick => pick.candidate.kind), ["ai_timeout:ai_wall", "validation:emoji", "validation:ephemeral"]);
});

test("dayHasRoom: an attempt starts only while its whole cap fits under the day's", () => {
  assert.equal(HEAL_LIMITS.attemptUsd, 0.5);
  assert.equal(HEAL_LIMITS.dailyUsd, 20);
  assert.equal(dayHasRoom(0), true);
  assert.equal(dayHasRoom(19.5), true);
  assert.equal(dayHasRoom(19.51), false);
  assert.equal(dayHasRoom(25), false);
});

const FILES = { "bot.ts": "import { show } from './show.ts';\nexport default {\n  async command(event, ctx) { await show(ctx); },\n};\n", "show.ts": "export async function show(ctx) {\n  const value = 'x';\n  await ctx.reply(value);\n}\n" };

test("diffFiles: a unified diff of the changed files, with how many lines went and came", () => {
  const after = { ...FILES, "show.ts": FILES["show.ts"].replace("const value = 'x';", "const value = 'x'.slice(0, 2000);\n  const more = 1;") };
  const diff = diffFiles(FILES, after);
  assert.deepEqual([diff.files, diff.added, diff.removed], [["show.ts"], 2, 1]);
  assert.equal(diff.text, [
    "--- a/show.ts", "+++ b/show.ts", "@@ -1,4 +1,5 @@",
    " export async function show(ctx) {", "-  const value = 'x';", "+  const value = 'x'.slice(0, 2000);", "+  const more = 1;", "   await ctx.reply(value);", " }",
  ].join("\n"));
  assert.deepEqual(diffFiles(FILES, FILES), { files: [], added: 0, removed: 0, text: "" });
});

const run = (event: string, ok: boolean, kind?: string): ReplayRun => ok ? { event, ok } : { event, ok, kind, error: `${kind} failed` };
const KIND = "validation:invalid_message";

test("healVerdict: verified when the failure reproduced on the live version and every reproduced event passes on the fix", () => {
  const failedOld = [run("1", false, KIND), run("2", false, KIND), run("3", true)];
  assert.deepEqual(healVerdict(KIND, { successOld: [], successNew: [], failedOld, failedNew: [run("1", true), run("2", true), run("3", true)] }),
    { state: "verified", reason: "check passed; 2 of 3 failed events reproduced on the live version, and all pass on the fix; no sampled successes available" });
  const still = healVerdict(KIND, { successOld: [], successNew: [], failedOld, failedNew: [run("1", true), run("2", false, KIND), run("3", true)] });
  assert.equal(still.state, "fix_failed");
  assert.match(still.reason, /^1 of 2 reproduced failed events still fail on the fix \(validation:invalid_message/);
  assert.equal(healVerdict(KIND, { successOld: [], successNew: [], failedOld, failedNew: [run("1", true)] }).state, "fix_failed", "one not replayed on the fix counts");
  const notAgain = healVerdict(KIND, { successOld: [], successNew: [], failedOld: [run("1", true), run("2", false, "state:exception")], failedNew: [run("1", true), run("2", true)] });
  assert.deepEqual(notAgain, { state: "not_reproduced", reason: `check passed; none of 2 failed events failed with ${KIND} on the live version in replay (passed, state:exception)` });
});

test("healPrompt: short, the scratch copy and what failed, the failures tool for the rest, nothing else changed, no save", () => {
  const text = healPrompt({ name: "stats", bot: "b-stats", version: 3, kind: KIND, count: 46, example: FIELD });
  assert.match(text, /^Your bot: stats \(pass bot: "stats"\)\. This task is from camelBots' self-healing/);
  assert.match(text, /scratch copy of its live version, v3, not its draft \(earlier attempts in your history worked on other copies\)\. These events keep failing on it \(46 times, validation:invalid_message\): Error: invalid message/);
  assert.match(text, /`failures`/);
  assert.match(text, /change nothing else/);
  assert.match(text, /You can't save or preview/);
  assert.ok(text.length < 1_200, `${text.length}`);
  const schema = healPrompt({ name: "feeds", bot: "b-feeds", version: 1, kind: "state:sql_schema", count: 288, example: "Error: no such table: feeds" });
  assert.match(schema, /create table if not exists/);
  assert.match(schema, /add the missing column with ALTER TABLE, preserving existing rows/);
  assert.match(schema, /on first use/);
});

test("healVerdict: a sampled success passing on live must pass on the fix, even when no failure reproduced", () => {
  const replay = { failedOld: [run("1", false, KIND)], failedNew: [run("1", true)], successOld: [run("2", true), run("3", false, "state:exception")], successNew: [run("2", true), run("3", false, "state:exception")] };
  assert.equal(healVerdict(KIND, replay).state, "verified", "an already-failing sample is not a regression");
  const broken = { ...replay, successNew: [run("2", false, "state:exception")] };
  const verdict = healVerdict(KIND, broken);
  assert.equal(verdict.state, "fix_failed");
  assert.match(verdict.reason, /sampled successes regressed on the fix: 2 \(state:exception/);
  assert.equal(healVerdict(KIND, { ...broken, failedOld: [run("1", true)] }).state, "fix_failed");
  assert.match(healVerdict(KIND, { ...replay, successNew: [] }).reason, /2 \(not replayed\)/);
  assert.match(healVerdict(KIND, { ...replay, successOld: [], successNew: [] }).reason, /no sampled successes available/);
});

/** A bot that answers /stats with an embed field `size` characters long (from the command's option), after reading its data. */
const STATS = (fix = false) => `export const manifest = { commands: [{ name: "stats", description: "Show stats", options: [{ name: "size", description: "How long", type: "integer" }] }] };
export default {
  async command(event, ctx) {
    const rows = await ctx.sql.query("select count(*) as n from scores");
    const value = "v".repeat(event.options.size) + rows[0].n;
    await ctx.reply({ embeds: [{ title: "Stats", fields: [{ name: "all", value${fix ? `: value.length > 1024 ? value.slice(0, 1023) + "…" : value` : ""} }] }] });
  },
};
`;
const command = (id: string, size: number): CommandEvent => ({
  kind: "command", bot: "b-stats", guild: "100000000000000002", channel: "200000000000000003", user: { id: "300000000000000004", name: "ana" }, at: 1, name: "stats",
  options: { size }, interaction: { id, token: "a-real-token-never-kept" },
});
/** A database file with a `scores` table of `n` rows, as Dispatcher.exportDatabase gives one. */
function database(n: number): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "heal-test-"));
  try {
    const db = new DatabaseSync(join(dir, "bot.sqlite"));
    db.exec("create table scores (id integer primary key, user text not null)");
    for (let i = 0; i < n; i++) db.prepare("insert into scores (user) values (?)").run(`u${i}`);
    db.close();
    return new Uint8Array(readFileSync(join(dir, "bot.sqlite")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("replayEvents: the live host's validation fails the same in replay, against a copy of the data, each event rolled back", { skip }, async () => {
  const live = await bundleBot({ "bot.ts": STATS() }, "bot.ts", { pool });
  const fixed = await bundleBot({ "bot.ts": STATS(true) }, "bot.ts", { pool });
  const events = [{ id: "1", payload: capturePayload(command("500000000000000001", 1100)) }, { id: "2", payload: capturePayload(command("500000000000000002", 10)) }];
  assert.equal(eventOf({ kind: "command", bot: "b", at: 1, truncated: 40_000 }), null, "a payload cut at capture isn't replayed");
  assert.equal((eventOf(events[0].payload) as CommandEvent).interaction.token, "replay");
  const data = database(3);
  const before = await replayEvents({ bot: "b-stats", script: live.script, manifest: live.manifest, events, database: data, pool });
  assert.deepEqual(before.map(entry => [entry.event, entry.ok, entry.kind]), [["1", false, KIND], ["2", true, undefined]]);
  assert.match(before[0].error!, /^Error: invalid message: embeds\[0\]\.fields\[0\]\.value/);
  const afterFix = await replayEvents({ bot: "b-stats", script: fixed.script, manifest: fixed.manifest, events, database: data, pool });
  assert.deepEqual(afterFix.map(entry => entry.ok), [true, true]);
  // Without the data, its query fails (state), on both: no copy, no fair replay.
  const empty = await replayEvents({ bot: "b-stats", script: live.script, manifest: live.manifest, events, database: null, pool });
  assert.deepEqual(empty.map(entry => entry.kind), ["state:sql_schema", "state:sql_schema"]);
});

test("replayEvents: a card can draw a saved image and a server picture", { skip }, async () => {
  const { script, manifest } = await bundleBot({ "bot.ts": `
    export const manifest = { commands: [{ name: "stats", description: "Show the card" }] };
    export default { async command(event, ctx) {
      const card = await ctx.images.renderSvg('<svg xmlns="http://www.w3.org/2000/svg" width="2" height="1">' +
        '<image href="asset:card" width="1" height="1"/><image href="pic_aaaaaaaaaaaaaaaaaaaaaaaaaa" x="1" width="1" height="1"/></svg>');
      await ctx.reply({ files: [card] });
    } };
  ` }, "bot.ts", { pool });
  const events = [{ id: "1", payload: capturePayload(command("500000000000000001", 1)) }];
  const runs = await replayEvents({ bot: "b-stats", script, manifest, events, database: null, pool });
  assert.deepEqual(runs.map(run => [run.event, run.ok]), [["1", true]], JSON.stringify(runs));
});

test("replayEvents: missing tables and columns reproduce on the copied schema, repairs roll back between events", { skip }, async () => {
  for (const [query, repair] of [
    ["select count(*) as n from feeds", 'await ctx.sql.exec("create table if not exists feeds (id integer primary key)");'],
    ["select points from scores", 'try { await ctx.sql.query("select points from scores"); } catch { await ctx.sql.exec("alter table scores add column points integer"); }'],
  ]) {
    const source = (fixed: boolean) => `export const manifest = { commands: [{ name: "stats", description: "Show stats" }] };
    export default { async command(event, ctx) {
      ${fixed ? repair : ""}
      await ctx.sql.query(${JSON.stringify(query)});
      const rows = await ctx.sql.query("select count(*) as n from scores");
      if (rows[0].n !== 3) throw new Error("lost existing data");
    } };`;
    const events = ["1", "2"].map(id => ({ id, payload: capturePayload(command(id, 1)) }));
    const input = { bot: "b-schema", events, database: database(3), pool };
    const live = await bundleBot({ "bot.ts": source(false) }, "bot.ts", { pool });
    const fixed = await bundleBot({ "bot.ts": source(true) }, "bot.ts", { pool });
    const old = await replayEvents({ ...input, ...live });
    const repaired = await replayEvents({ ...input, ...fixed });
    assert.deepEqual(old.map(run => run.kind), ["state:sql_schema", "state:sql_schema"]);
    assert.deepEqual(repaired.map(run => run.ok), [true, true]);
    assert.deepEqual((await replayEvents({ ...input, ...live })).map(run => run.kind), ["state:sql_schema", "state:sql_schema"], "the original copy is unchanged");
  }
});

// Per-server storage (docs/design/server-storage.md): each event in its server's copy, the shared copy as ctx.shared,
// and the version's migrations applied to each before the handler, as live.
const SCORES = "create table scores (id integer primary key, user text not null)";
const TOTALS = "create table totals (n integer not null)";
const G1 = "100000000000000002", G2 = "100000000000000007";
const SERVER_BOT = (fixed = false, storage = true) => `export const manifest = { ${storage ? 'storage: "server", ' : ""}commands: [{ name: "stats", description: "Show stats" }],
  migrations: [${JSON.stringify(SCORES)}${fixed ? ', "alter table scores add column points integer"' : ""}], sharedMigrations: [${JSON.stringify(TOTALS)}] };
export default { async command(event, ctx) {
  if (!event.guild) {
    await ctx.sql.exec("insert into totals (n) values (0)");
    let server = true;
    try { await ctx.sql.query("select 1 from scores"); } catch { server = false; }
    if (server) throw new Error("a server's table in the shared database");
    return;
  }
  const rows = await ctx.sql.query("select count(*) as n from scores");
  if (rows[0].n !== (event.guild === "${G1}" ? 3 : 0)) throw new Error("another server's data: " + rows[0].n);
  await ctx.sql.exec("insert into scores (user) values ('new')");
  await ctx.shared.sql.exec("insert into totals (n) values (?)", rows[0].n);
  const totals = await ctx.shared.sql.query("select count(*) as n from totals");
  if (totals[0].n !== 2) throw new Error("shared rows: " + totals[0].n);
  await ctx.sql.query("select points from scores");
} };`;
/** A database file as a live one is after `migrations` were applied (recorded in _camel_migrations), with `rows` run after. */
function migrated(migrations: string[], rows: string[] = []): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "heal-test-"));
  try {
    const db = new DatabaseSync(join(dir, "bot.sqlite"));
    db.exec("create table _camel_migrations (id integer primary key, checksum text not null)");
    migrations.forEach((sql, id) => { db.exec(sql); db.prepare("insert into _camel_migrations (id, checksum) values (?, ?)").run(id, createHash("sha256").update(sql).digest("hex")); });
    for (const sql of rows) db.exec(sql);
    db.close();
    return new Uint8Array(readFileSync(join(dir, "bot.sqlite")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const serverData = (): { database: Uint8Array; servers: Record<string, Uint8Array> } => ({
  database: migrated([TOTALS], ["insert into totals (n) values (9)"]),
  servers: { [G1]: migrated([SCORES], ["insert into scores (user) values ('a'), ('b'), ('c')"]) },
});

test("replayEvents: per-server storage runs each event in its server's copy with the shared copy beside it, migrated as live", { skip }, async () => {
  const live = await bundleBot({ "bot.ts": SERVER_BOT() }, "bot.ts", { pool });
  const fixed = await bundleBot({ "bot.ts": SERVER_BOT(true) }, "bot.ts", { pool });
  // A server with a copy, the same again (its writes and the shared ones were rolled back), a server with no database
  // yet (empty, then the migrations), and an event with no server (the shared database as ctx.sql).
  const events = [G1, G1, G2, null].map((guild, index) => ({ id: String(index + 1), payload: capturePayload({ ...command(`50000000000000001${index}`, 1), guild }) }));
  const data = serverData(), asked: string[] = [];
  const input = { bot: "b-servers", events, database: data.database, server: async (guild: string) => { asked.push(guild); return data.servers[guild] ?? null; }, pool };
  const old = await replayEvents({ ...input, ...live });
  assert.deepEqual(asked, [G1, G2], "a server's copy is read when its events are reached, once for those in a row");
  assert.deepEqual(old.map(run => [run.event, run.ok, run.kind]), [["1", false, "state:sql_schema"], ["2", false, "state:sql_schema"], ["3", false, "state:sql_schema"], ["4", true, undefined]], JSON.stringify(old));
  assert.match(old[0].error!, /no such column: points/);
  // The fix appends a migration: each server's copy gets it before the handler, and nothing of it is kept.
  const repaired = await replayEvents({ ...input, ...fixed });
  assert.deepEqual(repaired.map(run => run.ok), [true, true, true, true], JSON.stringify(repaired));
  assert.deepEqual((await replayEvents({ ...input, ...live })).map(run => run.ok), [false, false, false, true], "the copies are unchanged");
  // An applied migration edited: the event fails before its handler, as live records it.
  const edited = await bundleBot({ "bot.ts": SERVER_BOT().replace("user text not null", "user text") }, "bot.ts", { pool });
  const broken = await replayEvents({ ...input, ...edited });
  assert.equal(broken[0].ok, false);
  assert.match(broken[0].error!, new RegExp(`^Database migration failed \\(${G1}\\): Storage migration failed: Migration 1 changed after it was applied`));
  assert.equal(broken[3].ok, true, "the shared database's migrations are unchanged");
  // The shared list omitted after it was applied fails a server's event too, as live.
  const omitted = await bundleBot({ "bot.ts": SERVER_BOT().replace(/, sharedMigrations: \[[^\]]*\]/, "") }, "bot.ts", { pool });
  assert.match((await replayEvents({ ...input, ...omitted }))[0].error!, /^Database migration failed \(shared\): Storage migration failed: Migrations are append-only/);
});

test("replayEvents: a bot with one database gets its migrations when it declares them, and runs as before when it doesn't", { skip }, async () => {
  const source = (migrations: string) => `export const manifest = { commands: [{ name: "stats", description: "Show stats" }]${migrations} };
  export default { async command(event, ctx) {
    await ctx.sql.query("select count(*) from feeds");
    const rows = await ctx.sql.query("select count(*) as n from scores");
    if (rows[0].n !== 3) throw new Error("lost existing data");
  } };`;
  const events = ["1", "2"].map(id => ({ id, payload: capturePayload(command(id, 1)) }));
  const input = { bot: "b-one", events, database: database(3), server: async () => { throw new Error("a bot with one database has no server copies"); }, pool };
  const without = await bundleBot({ "bot.ts": source("") }, "bot.ts", { pool });
  assert.deepEqual((await replayEvents({ ...input, ...without })).map(run => run.kind), ["state:sql_schema", "state:sql_schema"]);
  const declared = await bundleBot({ "bot.ts": source(', migrations: ["create table feeds (id integer primary key)"]') }, "bot.ts", { pool });
  assert.deepEqual((await replayEvents({ ...input, ...declared })).map(run => run.ok), [true, true]);
  assert.deepEqual((await replayEvents({ ...input, ...without })).map(run => run.ok), [false, false], "the copy is unchanged");
});

const bundle = async (files: Record<string, string>) => {
  try { return { ok: true as const, ...await bundleBot(Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md"))), "bot.ts", { pool }) }; }
  catch (error) { if (error instanceof BundleError) return { ok: false as const, problems: error.problems }; throw error; }
};
const check = async (files: Record<string, string>) => { const bundled = await bundle(files); return { ok: bundled.ok, problems: bundled.ok ? [] : bundled.problems }; };
const FIXED = (source: string) => source.replace(`fields: [{ name: "all", value }]`, `fields: [{ name: "all", value: value.length > 1024 ? value.slice(0, 1023) + "…" : value }]`);

/**
 * A fake heal worker: its scratch copies (by id), the prompts it got, and what its run does to the scratch copy
 * (`edit`) and answers. Removed copies are noted.
 */
function fakeWorker(edit: (files: Record<string, string>) => Record<string, string> = files => ({ ...files, "bot.ts": FIXED(files["bot.ts"]) }), answer: { reply?: string; costUsd?: number; error?: string; code?: string } = { reply: "Trimmed the stats field to 1,024 characters.", costUsd: 0.04 }) {
  const copies = new Map<string, Record<string, string>>();
  const prompts: Array<{ agent: string; text: string; requestId: string; spendUsd: number }> = [];
  const removed: string[] = [];
  const done = new Set<string>();
  const options: Pick<HealerOptions, "scratch" | "worker" | "prompt" | "request" | "abort"> = {
    scratch: async (_bot, attempt, files) => {
      const id = `scratch-${attempt}`;
      copies.set(id, { ...files });
      return { id, files: async () => ({ ...copies.get(id)! }), remove: async () => { removed.push(id); copies.delete(id); } };
    },
    worker: async (bot, scratch) => `heal-agent-${bot}:${scratch.id}`,
    prompt: async (agent, input) => {
      prompts.push({ agent, ...input });
      const id = agent.split(":")[1];
      copies.set(id, edit(copies.get(id)!));
      done.add(input.requestId);
    },
    request: async (_agent, requestId) => done.has(requestId)
      ? { id: requestId, state: "completed", outcome: { result: { reply: answer.reply ?? "", ...(answer.error ? { error: answer.error, code: answer.code } : {}), usage: { costUsd: answer.costUsd ?? 0 } } } }
      : { id: requestId, state: "running" },
    abort: async () => {},
  };
  return { options, prompts, removed, copies };
}

/** b-stats: owned by u-ana, idle 10 h, v3 live, with `failures` captured failed /stats events and 2 sampled successes. */
async function seed(bot: string, failures: number, size = 1100) {
  await db.query("insert into users (id, name) values ('u-ana', 'ana') on conflict do nothing");
  await db.query("insert into discord_bots (bot, name, manifest) values ($1, $1, '{}')", [bot]);
  await db.query("insert into app_bots (bot, owner, updated_at) values ($1, 'u-ana', now() - interval '10 hours')", [bot]);
  const live = skip ? { script: "", manifest: {} } : await bundleBot({ "bot.ts": STATS() }, "bot.ts", { pool });
  await db.query("insert into bot_versions (bot, version, script, manifest, created_at) values ($1, 3, $2, $3, now() - interval '1 day')", [bot, live.script, JSON.stringify(live.manifest)]);
  await db.query("insert into bot_releases (bot, version) values ($1, 3)", [bot]);
  for (let i = 0; i < failures + 2; i++) {
    const ok = i >= failures;
    const event = command(`5000000000000001${String(i).padStart(2, "0")}`, ok ? 5 : size);
    const { rows: [row] } = await db.query(`insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name, at)
      values ($1, 3, 'command', $2, $3, $4, 10, 'n', 'stats', now() - interval '1 hour') returning id`, [bot, ok, ok ? null : "code", ok ? null : FIELD.replace("fields[9]", "fields[0]")]);
    await db.query("insert into bot_event_payloads (event_id, bot, kind, name, ok, payload) values ($1, $2, 'command', 'stats', $3, $4)", [row.id, bot, ok, JSON.stringify({ ...capturePayload({ ...event, bot }) as object })]);
  }
}

/** The bot gone (deleted bots are never attempted), so the next test's is the only candidate. */
const drop = (bot: string) => db.query("delete from app_bots where bot = $1", [bot]);

const POLL = { limits: { pollMs: 1 } };

test("Healer: HEAL_MODE off attempts nothing; shadow prompts the heal worker on a scratch copy once, records the prompt, diff, check and replay, never releasing", { skip }, async () => {
  await seed("b-stats", 3);
  const fake = fakeWorker();
  const exported: string[] = [];
  const options = { db, team: [], bundle, check, pool, ...POLL, ...fake.options, sources: async () => ({ "bot.ts": STATS(), "NOTES.md": "# stats" }), exportDatabase: async (bot: string) => { exported.push(bot); return database(1); } };
  assert.deepEqual(await new Healer({ ...options, mode: "off" }).round(), { mode: "off", attempted: 0, skipped: "off" });
  assert.equal((await db.query("select count(*)::int as n from heal_attempts")).rows[0].n, 0);

  const healer = new Healer({ ...options, mode: "shadow" });
  assert.deepEqual(await healer.round(), { mode: "shadow", attempted: 1 });
  const { rows: [row] } = await db.query("select * from heal_attempts");
  assert.deepEqual([row.bot, row.version, row.fixed_version, row.class, row.kind, row.mode, row.state, Number(row.cost_usd), row.files_changed, row.check_ok],
    ["b-stats", 3, null, "validation", KIND, "shadow", "verified", 0.04, 1, true]);
  assert.equal(row.reason, "check passed; 3 of 3 failed events reproduced on the live version, and all pass on the fix; 2 of 2 sampled successes passed on live; none regressed");
  assert.equal(row.summary, "Trimmed the stats field to 1,024 characters.");
  assert.match(row.diff, /^--- a\/bot.ts\n\+\+\+ b\/bot.ts\n@@ /);
  assert.deepEqual([row.replay.failedOld.length, row.replay.failedNew.length, row.replay.successOld.length, row.replay.successNew.length, row.replay.data], [3, 3, 2, 2, "copy"]);
  // The heal worker got the prompt (and the attempt's cap), on a scratch copy that is gone after.
  assert.equal(row.prompt, fake.prompts[0].text);
  assert.deepEqual([fake.prompts.length, fake.prompts[0].requestId, fake.prompts[0].spendUsd, row.agent, row.volume], [1, `heal-${row.id}`, 0.5, `heal-agent-b-stats:scratch-${row.id}`, `scratch-${row.id}`]);
  assert.deepEqual(fake.removed, [`scratch-${row.id}`]);
  assert.deepEqual(exported, ["b-stats"]);
  // Nothing of the bot's changed: its release and versions are as they were.
  assert.deepEqual((await db.query("select version from bot_releases where bot = 'b-stats'")).rows, [{ version: 3 }]);
  assert.equal((await db.query("select count(*)::int as n from bot_versions where bot = 'b-stats'")).rows[0].n, 1);
  const { rows: events } = await db.query("select kind, subject, detail from ops_events where kind like 'heal_%' order by id");
  assert.deepEqual(events.map(event => [event.kind, event.subject, event.detail.state ?? null]), [["heal_attempted", "b-stats", null], ["heal_verified", "b-stats", "verified"]]);

  // Once: the same failure again isn't attempted, nor the bot again today.
  await db.query("insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name) values ('b-stats', 3, 'command', false, 'code', $1, 1, 'n', 'stats')", [FIELD]);
  assert.deepEqual(await healer.round(), { mode: "shadow", attempted: 0 });
  assert.equal(fake.prompts.length, 1);

  // The ops views: the list, one attempt with its prompt and diff, and the CLI's text.
  const listed = await healAttempts(db, 86_400);
  assert.deepEqual([listed.attempts.length, listed.states, listed.spentTodayUsd], [1, { verified: 1 }, 0.04]);
  const handler = opsHandler({ db, token: "t".repeat(40), operator: tokenOperator("t".repeat(40)) });
  const get = async (path: string) => (await handler(new Request(`http://x/ops/${path}`, { headers: { authorization: `Bearer ${"t".repeat(40)}` } })))!;
  const body = await (await get("heal/attempts?since=1d")).json() as any;
  assert.equal(body.attempts[0].state, "verified");
  const one = await (await get(`heal/attempts/${body.attempts[0].id}`)).json() as any;
  assert.match(one.attempt.diff, /value\.slice\(0, 1023\)/);
  assert.equal(one.attempt.prompt, row.prompt);
  assert.equal((await get("heal/attempts/999999")).status, 404);
  const text = healAttemptsReport(body);
  const shown = healAttemptReport(one.attempt);
  if (process.env.HEAL_REPORT) console.log(`${text}\n\n${shown}`);
  assert.match(text, /^Self-healing attempts since .*: 1 \(verified 1\)\. Spent today \(UTC\): \$0\.04\./);
  assert.match(text, /@b-stats +3 +validation:invalid_message +shadow +verified +0\.040 +ok +1f \+1\/-1/);
  assert.match(shown, /Heal worker: Trimmed the stats field/);
  assert.match(shown, /Check: passed/);
  assert.match(shown, /Failed events on the live version: 0 of 3 passed/);
  assert.match(shown, /Failed events on the fix: 3 of 3 passed/);
  await db.query("delete from heal_attempts");
  await db.query("delete from ops_events");
  await drop("b-stats");
});

test("Healer: missing schema is attempted and verified only against an exported database", { skip }, async () => {
  const source = `${STATS().split("export default")[0]}export default { async command(event, ctx) {
    await ctx.sql.query("select count(*) from feeds");
    const rows = await ctx.sql.query("select count(*) as n from scores");
    if (rows[0].n !== 1) throw new Error("lost existing data");
  } };`;
  for (const copied of [true, false]) {
    const bot = `b-schema-${copied}`;
    await seed(bot, 2);
    const live = await bundleBot({ "bot.ts": source }, "bot.ts", { pool });
    await db.query("update bot_versions set script = $2, manifest = $3 where bot = $1", [bot, live.script, JSON.stringify(live.manifest)]);
    await db.query("update bot_events set error = 'Error: no such table: feeds' where bot = $1 and not ok", [bot]);
    const fake = fakeWorker(files => ({ ...files, "bot.ts": source.replace('await ctx.sql.query("select count(*) from feeds");',
      'await ctx.sql.exec("create table if not exists feeds (id integer primary key)"); await ctx.sql.query("select count(*) from feeds");') }));
    const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options,
      sources: async () => ({ "bot.ts": source }), exportDatabase: async () => { if (!copied) throw new Error("export unavailable"); return database(1); } });
    assert.equal((await healer.round()).attempted, 1);
    const { rows: [row] } = await db.query("select state, kind, reason, replay from heal_attempts where bot = $1", [bot]);
    assert.equal(row.kind, "state:sql_schema");
    assert.equal(row.state, copied ? "verified" : "error", row.reason);
    if (copied) assert.equal(row.replay.data, "copy");
    else assert.equal(row.reason, "export unavailable");
    assert.match(fake.prompts[0].text, /create table if not exists/);
    assert.equal(fake.removed.length, 1);
    await drop(bot);
  }
  await db.query("delete from heal_attempts");
});

test("Healer: per-server storage replays against each event's server's copy; a fix that switches storage mode is refused", { skip }, async () => {
  for (const switched of [false, true]) {
    const bot = `b-server-${switched}`;
    await seed(bot, 2);
    const live = await bundleBot({ "bot.ts": SERVER_BOT() }, "bot.ts", { pool });
    await db.query("update bot_versions set script = $2, manifest = $3 where bot = $1", [bot, live.script, JSON.stringify(live.manifest)]);
    await db.query("update bot_events set error = 'Error: no such column: points' where bot = $1 and not ok", [bot]);
    const fake = fakeWorker(() => ({ "bot.ts": SERVER_BOT(true, !switched) }));
    const asked: string[] = [];
    const data = serverData();
    const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options, sources: async () => ({ "bot.ts": SERVER_BOT() }),
      exportDatabase: async () => data.database, exportServerDatabase: async (_bot, guild) => { asked.push(guild); return data.servers[guild] ?? null; } });
    assert.equal((await healer.round()).attempted, 1);
    const { rows: [row] } = await db.query("select state, kind, reason, replay from heal_attempts where bot = $1", [bot]);
    assert.equal(row.kind, "state:sql_schema");
    if (switched) {
      assert.deepEqual([row.state, row.reason], ["fix_failed", "the fix changes manifest.storage, which would leave the bot's data behind"]);
      assert.deepEqual(asked, [], "nothing was replayed");
    } else {
      assert.equal(row.state, "verified", row.reason);
      assert.deepEqual(asked, [G1], "the seeded events' server, once");
      assert.equal(row.replay.failedOld.length, 2);
      assert.ok(row.replay.failedNew.every((run: ReplayRun) => run.ok) && row.replay.successNew.every((run: ReplayRun) => run.ok), JSON.stringify(row.replay));
    }
    await drop(bot);
  }
  await db.query("delete from heal_attempts");
});

test("Healer: sampled regression fails; no samples is noted; successes are capped to the latest ten", { skip }, async () => {
  for (const mode of ["regression", "none", "cap"]) {
    const bot = `b-sample-${mode}`;
    await seed(bot, 2);
    if (mode === "none") await db.query("delete from bot_event_payloads where bot = $1 and ok", [bot]);
    const latest: string[] = [];
    if (mode === "cap") {
      for (let i = 0; i < 12; i++) {
        const { rows: [row] } = await db.query(`insert into bot_events (bot, version, kind, ok, wall_ms, node, name)
          values ($1, 3, 'command', true, 1, 'n', 'stats') returning id::text`, [bot]);
        latest.unshift(row.id);
        await db.query(`insert into bot_event_payloads (event_id, bot, kind, ok, payload, at)
          values ($1, $2, 'command', true, $3, now() + make_interval(secs => $4))`,
          [row.id, bot, JSON.stringify(capturePayload({ ...command(row.id, 5), bot })), i]);
      }
      // Even a newer truncated capture cannot displace a replayable sample.
      await db.query(`insert into bot_event_payloads (event_id, bot, kind, ok, payload, at)
        values (-1000, $1, 'command', true, '{"kind":"command","truncated":40000}', now() + interval '1 hour')`, [bot]);
    }
    const fake = fakeWorker(files => ({ ...files, "bot.ts": FIXED(files["bot.ts"]).replace(
      "const rows =", mode === "regression" ? 'if (event.options.size < 10) throw new Error("small stats broke"); const rows =' : "const rows =") }));
    const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options, sources: async () => ({ "bot.ts": STATS() }), exportDatabase: async () => database(1) });
    assert.equal((await healer.round()).attempted, 1);
    const { rows: [row] } = await db.query("select state, reason, replay from heal_attempts where bot = $1", [bot]);
    assert.equal(row.state, mode === "regression" ? "fix_failed" : "verified", row.reason);
    if (mode === "regression") {
      assert.equal(row.replay.successOld.every((run: ReplayRun) => run.ok), true);
      assert.equal(row.replay.successNew.every((run: ReplayRun) => !run.ok), true);
      for (const run of row.replay.successNew) assert.ok(row.reason.includes(run.event), "each regression is identified");
    } else if (mode === "none") {
      assert.deepEqual(row.replay.successOld, []);
      assert.deepEqual(row.replay.notes, ["no sampled successes available"]);
      assert.match(row.reason, /no sampled successes available/);
    } else {
      assert.deepEqual(row.replay.successOld.map((run: ReplayRun) => run.event), latest.slice(0, 10));
      assert.deepEqual(row.replay.successNew.map((run: ReplayRun) => run.event), latest.slice(0, 10));
    }
    await drop(bot);
  }
  await db.query("delete from heal_attempts");
});

test("Healer: a worker that changes nothing, a fix that fails check or still fails, and a run that hits its cap, each recorded as such", { skip }, async () => {
  const cases: Array<[string, ReturnType<typeof fakeWorker>, string, RegExp]> = [
    ["b-none", fakeWorker(files => files, { reply: "The code can't fix this." }), "fix_failed", /^the heal worker changed nothing$/],
    ["b-broken", fakeWorker(files => ({ ...files, "bot.ts": files["bot.ts"].replace("export default {", "export default {{") })), "fix_failed", /^check failed: /],
    ["b-still", fakeWorker(files => ({ ...files, "bot.ts": files["bot.ts"].replace("const value = ", "const value2 = 1; const value = ") })), "fix_failed", /^3 of 3 reproduced failed events still fail on the fix/],
    ["b-cost", fakeWorker(files => files, { error: "The run reached its spend limit", code: "spend_limit", costUsd: 0.5 }), "over_budget", /^the heal worker's run ended: spend_limit: /],
  ];
  for (const [bot, fake, state, reason] of cases) {
    await seed(bot, 3);
    const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options, sources: async () => ({ "bot.ts": STATS() }), exportDatabase: async () => database(1) });
    assert.equal((await healer.round()).attempted, 1, bot);
    const { rows: [row] } = await db.query("select state, reason from heal_attempts where bot = $1", [bot]);
    assert.equal(row.state, state, `${bot}: ${row.reason}`);
    assert.match(row.reason, reason, bot);
    assert.equal(fake.removed.length, 1, `${bot}: its scratch copy is removed`);
    await drop(bot);
  }
  await db.query("delete from heal_attempts");
});

test("Healer: the day's $20 is never passed: no attempt starts once a whole attempt's cap doesn't fit", { skip }, async () => {
  await seed("b-cap", 2);
  await db.query("insert into heal_attempts (bot, version, class, kind, signature, mode, state, cost_usd) values ('b-other', 1, 'validation', $1, 'x', 'shadow', 'fix_failed', 19.6)", [KIND]);
  const fake = fakeWorker();
  const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options, sources: async () => ({ "bot.ts": STATS() }), exportDatabase: async () => database(1) });
  const result = await healer.round();
  assert.equal(result.attempted, 0);
  assert.match(result.skipped!, /the day's \$20 is spent \(\$19\.60\)/);
  assert.equal(fake.prompts.length, 0);
  // Yesterday's spend doesn't count.
  await db.query("update heal_attempts set started_at = now() - interval '1 day' where bot = 'b-other'");
  assert.equal((await healer.round()).attempted, 1);
  assert.equal((await db.query("select state from heal_attempts where bot = 'b-cap'")).rows[0].state, "verified");
  await db.query("delete from heal_attempts");
  await drop("b-cap");
});

test("Healer: our failures are `error` (the version's sources unrecorded); the watcher opens heal_errors past 3 and half; old attempts are pruned", async () => {
  await seed("b-err", 2);
  const fake = fakeWorker();
  const healer = new Healer({ db, mode: "shadow", bundle, check, pool, ...POLL, ...fake.options, sources: async () => null, exportDatabase: async () => database(1) });
  assert.equal((await healer.round()).attempted, 1);
  const { rows: [row] } = await db.query("select state, reason, finished_at from heal_attempts where bot = 'b-err'");
  assert.deepEqual([row.state, row.reason, fake.prompts.length], ["error", "v3's sources were not recorded", 0]);
  const findings = async () => (await detect(db)).filter(finding => finding.check === "heal_errors");
  assert.deepEqual(await findings(), [], "one error of one is under the threshold");
  for (let i = 0; i < 3; i++) await db.query("insert into heal_attempts (bot, version, class, kind, signature, mode, state, reason, finished_at) values ($1, 1, 'validation', $2, $3, 'shadow', 'error', 'camelRun 503', now())", [`b-e${i}`, KIND, `s${i}`]);
  await db.query("insert into heal_attempts (bot, version, class, kind, signature, mode, state, finished_at) values ('b-ok', 1, 'validation', $1, 's', 'shadow', 'verified', now())", [KIND]);
  const [finding] = await findings();
  assert.equal(finding.summary, "4 of 5 self-healing attempts in 24 h failed for our reasons (latest: camelRun 503)");
  await db.query("update heal_attempts set started_at = now() - interval '31 days'");
  await pruneHealAttempts(db);
  assert.equal((await db.query("select count(*)::int as n from heal_attempts")).rows[0].n, 0);
  assert.equal(await healAttempt(db, "nope"), null);
  await drop("b-err");
});

test("safeInput: what a bot was asked, never who asked or a message's text", () => {
  const base = { bot: "b1", guild: "100000000000000002", channel: "200000000000000003", user: { id: "300000000000000004", name: "ana" }, at: 1 };
  const file = { id: "400000000000000005", name: "map.png", url: "https://cdn.discordapp.com/x", contentType: "image/png", size: 2048 };
  const cmd: CommandEvent = { ...base, kind: "command", name: "roll", options: { sides: 20, file }, interaction: { id: "1", token: "t" } };
  assert.deepEqual(safeInput(capturePayload(cmd)), { kind: "command", command: "roll", options: { sides: 20, file: { file: "map.png", contentType: "image/png", size: 2048 } } });
  const form: InteractionEvent = { ...base, kind: "interaction", customId: "signup", modal: "join", fields: { why: "fun" }, values: ["a"], interaction: { id: "2", token: "t" } };
  assert.deepEqual(safeInput(capturePayload(form)), { kind: "interaction", customId: "signup", values: ["a"], modal: "join", fields: { why: "fun" } });
  const message: MessageEvent = { ...base, kind: "message", message: { id: "3", content: "my secret plan", mentionsBot: true, attachments: [{ ...file, voice: { seconds: 4 } }] } };
  const shown = safeInput(capturePayload(message));
  assert.deepEqual(shown, { kind: "message", length: 14, mentionsBot: true, fromBot: false, reply: false, attachments: [{ file: "map.png", contentType: "image/png", size: 2048, voiceSeconds: 4 }] });
  assert.doesNotMatch(JSON.stringify(shown), /secret|ana|300000000000000004/);
  const alarm: ScheduleEvent = { bot: "b1", at: 1, kind: "schedule", name: "daily", guild: null, channel: null, user: null, scheduledAt: 1, firedAt: 1, data: { n: 1 } };
  assert.deepEqual(safeInput(capturePayload(alarm)), { kind: "schedule", schedule: "daily", data: { n: 1 } });
  assert.deepEqual(safeInput({ kind: "command", bot: "b1", at: 1, truncated: 40_000 }), { kind: "command", truncated: true });
  // A grouped command (and its form) by group and name, as a preview takes it again: /giveaway create isn't /ember create.
  assert.deepEqual(safeInput(capturePayload({ ...cmd, name: "create", group: "giveaway", options: {} })), { kind: "command", command: "giveaway create", options: {} });
  assert.deepEqual(safeInput(capturePayload({ ...base, kind: "interaction", customId: "create", group: "ember", fields: { n: "x" }, interaction: { id: "2", token: "t" } })),
    { kind: "interaction", customId: "ember create", fields: { n: "x" } });
});

test("failureGroups: a bot's failures by version, event and error shape, most first, with up to 2 safe example inputs", async () => {
  await seed("b-groups", 3, 1100);
  await db.query("insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, name) values ('b-groups', 2, 'schedule', false, 'wall', $1, 1, 'n', 'daily')", ["Time limit exceeded: the event took over 30000 ms while ai was still running"]);
  const { groups } = await failureGroups(db, "b-groups");
  assert.deepEqual(groups.map(group => [group.version, group.live, group.event, group.name, group.class, group.count, group.examples.length]),
    [[3, true, "command", "stats", KIND, 3, 2], [2, false, "schedule", "daily", "ai_timeout:ai_wall", 1, 0]]);
  assert.match(groups[0].error, /^Error: invalid message: embeds\[0\]\.fields\[0\]\.value/);
  assert.deepEqual(groups[0].examples[0], { kind: "command", command: "stats", options: { size: 1100 } });
  await drop("b-groups");
});
