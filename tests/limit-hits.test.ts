// Limits people hit, seen (src/ops/limit-hits.ts, src/ops/watcher.ts): the helper's throttle and counts, the
// paying_person_limited finding, the digest's "Limits yesterday" line, findings keeping their counts, and a bot's
// database near its cap. On Postgres.
import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SendLimiter } from "../src/discord/host.ts";
import { flushLimitHits } from "../src/ops/events.ts";
import { limitHit, takeLimitHits } from "../src/ops/limit-hits.ts";
import { CHECK_CLASS, camelRunBusy, detect, digest, limitsYesterday, payingPersonLimited, reconcile, refreshExternal } from "../src/ops/watcher.ts";
import { testDatabase } from "./storage-helpers.ts";

// Recent hits should land on the same UTC day even when the suite runs at midnight.
const fixtureNow = new Date("2026-11-15T12:00:00Z");
const { pool } = await testDatabase({ now: fixtureNow });
const db = pool();

const PAYER = "500000000000000001";
const FREE = "500000000000000002";
const TESTER = "500000000000000003";
await db.query("insert into users (id, name) select id, 'u' || id from unnest($1::text[]) as id", [[PAYER, FREE, TESTER]]);
await db.query("insert into app_bots (bot, owner) values ('bp0000000000000a', $1), ('bf0000000000000a', $2)", [PAYER, FREE]);
await db.query("insert into discord_bots (bot, name) values ('bp0000000000000a', 'payerbot'), ('bf0000000000000a', 'freebot')");

const buy = (owner: string, entitlement: string, ago = "1 hour", extra: { test?: boolean; deleted?: boolean; granted?: boolean } = {}) => db.query(`
  insert into credit_purchases (entitlement, owner, sku, product, type, test, deleted, granted_at)
  values ($1, $2, 'sku', 'pack500', 8, $3, $4, case when $5::boolean then now() - $6::interval end)`, [entitlement, owner, extra.test ?? false, extra.deleted ?? false, extra.granted ?? true, ago]);
const event = (kind: string, subject: string, detail: unknown = {}, ago = "1 minute") =>
  db.query("insert into ops_events (kind, subject, detail, at) values ($1, $2, $3, now() - $4::interval)", [kind, subject, JSON.stringify(detail), ago]);
const failed = (bot: string, reason: string, ago = "1 minute") => db.query(`
  insert into bot_events (bot, version, kind, ok, reason, error, wall_ms, node, at) values ($1, 1, 'message', false, $2, 'x', 5, 'n1', now() - $3::interval)`, [bot, reason, ago]);

beforeEach(async () => {
  mock.timers.enable({ apis: ["Date"], now: fixtureNow });
  await db.query("delete from credit_purchases; delete from ops_events; delete from bot_events; delete from moderation_breakers; delete from ops_findings; delete from ops_state; delete from bot_snapshots; delete from bot_releases; delete from bot_versions; delete from builder_daily");
  takeLimitHits();
});
afterEach(() => mock.timers.reset());

test("limitHit: one line per limit, bot and minute; every hit counted; nothing but what it was given", () => {
  const lines: string[] = [];
  const log = mock.method(console, "log", (line: string) => { lines.push(line); });
  try {
    const at = Date.UTC(2026, 9, 30, 12, 0, 1);
    for (let i = 0; i < 5; i++) limitHit("rate:DMs", "b1", null, 10, at + i);
    assert.equal(lines.length, 1, "five hits in a minute, one line");
    assert.deepEqual(JSON.parse(lines[0]!), { type: "limit_hit", limit: "rate:DMs", bot: "b1", owner: null, value: 10 });
    limitHit("rate:DMs", "b2", null, 10, at);
    limitHit("schedules", "b1", null, 25, at);
    assert.equal(lines.length, 3, "another bot, another limit: their own lines");
    limitHit("rate:DMs", "b1", null, 10, at + 60_000);
    assert.equal(lines.length, 4, "the next minute, one more");
    limitHit("help_requests", null, "owner1", 5, at + 60_000);
    limitHit("help_requests", null, "owner1", 5, at + 60_001);
    limitHit("help_requests", null, "owner2", 5, at + 60_001);
    assert.equal(lines.length, 6, "with no bot, per owner");
    const taken = takeLimitHits();
    assert.deepEqual(taken.find(hit => hit.limit === "rate:DMs" && hit.bot === "b1")?.n, 6, "every hit is counted, past the lines");
    assert.deepEqual(takeLimitHits(), [], "a take leaves none");
  } finally { log.mock.restore(); }
});

test("limitHit: the distinct keys held between takes stop growing; what comes after counts under the limit alone", () => {
  const log = mock.method(console, "log", () => {});
  try {
    const at = Date.UTC(2026, 9, 30, 12, 1, 1);
    for (let i = 0; i < 5_010; i++) limitHit("rate:DMs", `b${i}`, null, 10, at);
    const taken = takeLimitHits();
    assert.ok(taken.length <= 5_001);
    assert.equal(taken.reduce((sum, hit) => sum + hit.n, 0), 5_010);
    assert.equal(taken.find(hit => hit.bot === null)?.n, 10);
  } finally { log.mock.restore(); }
});

test("a refusal by a SendLimiter is a hit named for what it limits", () => {
  const log = mock.method(console, "log", () => {});
  try {
    const limiter = new SendLimiter({ limit: 1, windowMs: 60_000, what: "DMs" });
    limiter.take("bq");
    assert.throws(() => limiter.take("bq"), /slow down/);
    assert.deepEqual(takeLimitHits().map(hit => [hit.limit, hit.bot, hit.value, hit.n]), [["rate:DMs", "bq", 1, 1]]);
  } finally { log.mock.restore(); }
});

test("a node's hits go out as one limit_hits event, past the minute's limit on events, and the digest reads them with their people", async () => {
  const log = mock.method(console, "log", () => {});
  try {
    limitHit("rate:DMs", "bf0000000000000a", null, 10);
    limitHit("rate:DMs", "bf0000000000000a", null, 10);
    limitHit("rate:DMs", "bp0000000000000a", null, 10);
    limitHit("help_requests", null, TESTER, 5);
    await flushLimitHits(db, "n1");
    await flushLimitHits(db, "n1");
  } finally { log.mock.restore(); }
  const { rows } = await db.query("select detail from ops_events where kind = 'limit_hits'");
  assert.equal(rows.length, 1, "nothing to flush writes nothing");
  await db.query("update ops_events set at = date_trunc('day', now()) - interval '1 hour' where kind = 'limit_hits'");
  await buy(PAYER, "e1", "3 days");
  await event("builder_budget", FREE, {}, "26 hours");
  await db.query("update ops_events set at = date_trunc('day', now()) - interval '2 hours' where kind = 'builder_budget'");
  await event("builder_turn_error", PAYER, { error: "This end user reached the daily limit of $5.00 of paid credit" }, "0 hours");
  await event("builder_turn_error", PAYER, { error: "The model returned an error" }, "0 hours");
  await db.query("update ops_events set at = date_trunc('day', now()) - interval '3 hours' where kind = 'builder_turn_error'");
  await failed("bf0000000000000a", "wall");
  await db.query("update bot_events set at = date_trunc('day', now()) - interval '1 hour'");
  const line = await limitsYesterday(db);
  assert.equal(line, "Limits yesterday: rate:DMs 3 (2 people, 0 serious, 1 paying) · builder_budget 2 (2 people, 0 serious, 1 paying) · event_wall 1 (1 person, 0 serious, 0 paying) · help_requests 1 (1 person, 0 serious, 0 paying)");
  assert.match((await digest(db)).text, /^Limits yesterday: rate:DMs 3 /m);
  // Serious: a live bot, and camel-builder on three of the last 30 days.
  await db.query("insert into bot_versions (bot, version, script, manifest) values ('bf0000000000000a', 1, '', '{}')");
  await db.query("insert into bot_releases (bot, version) values ('bf0000000000000a', 1)");
  await db.query(`insert into builder_daily (owner, day, source, messages) select $1, (now() at time zone 'utc')::date - n, 'web', 1 from generate_series(1, 3) as n`, [FREE]);
  assert.match(await limitsYesterday(db), /rate:DMs 3 \(2 people, 1 serious, 1 paying\)/);
});

test("limitsYesterday says none when nobody hit one", async () => {
  assert.equal(await limitsYesterday(db), "Limits yesterday: none");
});

test("paying_person_limited: what a person who bought credits hit after buying, once per person, signal and day, emailed like a platform fault", async () => {
  assert.equal(CHECK_CLASS.paying_person_limited, "platform_fault");
  await buy(PAYER, "e1", "2 hours");
  // Before they bought: not them yet. And what others hit, and turn errors that aren't credit, are nothing to it.
  await event("builder_budget", PAYER, { dailyUsd: 1 }, "3 hours");
  await event("builder_budget", FREE, { dailyUsd: 1 });
  await event("builder_turn_error", PAYER, { error: "The model returned an error" });
  assert.deepEqual(await payingPersonLimited(db), []);
  // The 18:12 shape: a turn stopped at paid credit's daily limit.
  await event("builder_turn_error", PAYER, { error: "This end user reached the daily limit of $5.00 of paid credit for \"builder\", and the free $1.00 for \"builder\" today is used up" });
  await event("builder_turn_error", PAYER, { error: "This end user reached the daily limit of $5.00 of paid credit for \"builder\", and the free $1.00 for \"builder\" today is used up" });
  await event("voice_session_refused", "bp0000000000000a", { status: 402 });
  await failed("bp0000000000000a", "wall");
  await failed("bp0000000000000a", "cpu");
  await failed("bp0000000000000a", "code");
  await failed("bf0000000000000a", "wall");
  await db.query(`insert into moderation_breakers (bot, kind, count, max, guild, tripped_at, until) values ('bp0000000000000a', 'members', 21, 20, 'g', now() - interval '1 minute', now() + interval '29 minutes')`);
  const found = await payingPersonLimited(db);
  const by = Object.fromEntries(found.map(finding => [finding.detail!.signal, finding]));
  assert.deepEqual(Object.keys(by).sort(), ["builder_credit", "cpu", "moderation_breaker", "voice_refused", "wall"]);
  assert.equal(by.builder_credit!.hits, 2);
  const day = fixtureNow.toISOString().slice(0, 10);
  assert.equal(by.builder_credit!.key, `paying_person_limited:${PAYER}:builder_credit:${day}`);
  assert.match(by.builder_credit!.summary, /who bought credits, was held back: builder_credit 2 times today/);
  // Opens and counts once a key; more hits go on the same row without opening another.
  const { opened } = await reconcile(db, found);
  assert.ok(opened.some(row => row.key === by.builder_credit!.key));
  await event("builder_turn_error", PAYER, { error: "This end user is out of credit: the free $1.00" });
  const again = await reconcile(db, await payingPersonLimited(db));
  assert.ok(!again.opened.some(row => row.key === by.builder_credit!.key));
  const { rows: [row] } = await db.query("select hits, class from ops_findings where key = $1", [by.builder_credit!.key]);
  assert.deepEqual(row, { hits: 3, class: "platform_fault" });
  // Quiet again past the window: nothing new, and the row keeps its count.
  await db.query("update ops_events set at = at - interval '20 minutes'; update bot_events set at = at - interval '20 minutes'; update moderation_breakers set tripped_at = tripped_at - interval '20 minutes'");
  assert.deepEqual(await payingPersonLimited(db), []);
});

test("paying_person_limited: a test purchase, a refund and a purchase not yet granted don't make someone paying", async () => {
  await buy(TESTER, "t1", "2 hours", { test: true });
  await buy(TESTER, "t2", "2 hours", { deleted: true });
  await buy(TESTER, "t3", "2 hours", { granted: false });
  await event("builder_budget", TESTER);
  assert.deepEqual(await payingPersonLimited(db), []);
});

test("a finding's count: greatest of what it is told on an open row; none for checks that don't count", async () => {
  const finding = { key: "moderation_breaker:bx", check: "moderation_breaker", severity: "warn" as const, summary: "s", hits: 2 };
  await reconcile(db, [finding]);
  await reconcile(db, [{ ...finding, hits: 5 }]);
  await reconcile(db, [{ ...finding, hits: 4 }]);
  await reconcile(db, [{ key: "http_5xx", check: "http_5xx", severity: "warn", summary: "s" }, { ...finding, hits: 4 }]);
  const { rows } = await db.query("select key, hits from ops_findings order by key");
  assert.deepEqual(rows, [{ key: "http_5xx", hits: null }, { key: "moderation_breaker:bx", hits: 5 }]);
});

test("camelRun's internal tier has no busy-agent limit: the read is kept, and no warning", async () => {
  const now = new Date("2026-10-30T12:00:00Z");
  await refreshExternal(db, { busyAgents: async () => ({ busy: 900, limit: null }) }, now);
  const { rows: [kept] } = await db.query("select value from ops_state where key = 'camelrun_busy'");
  assert.deepEqual([JSON.parse(kept.value).peak, JSON.parse(kept.value).limit], [900, null]);
  assert.deepEqual(await camelRunBusy(db, now), []);
});

test("bot_storage: a database at 80% of its cap is found, under it isn't", async () => {
  const insert = (bot: string, bytes: number) => db.query("insert into bot_snapshots (bot, seq, key, sha256, hash, bytes) values ($1, 1, $1, 's', '\\x00', $2)", [bot, bytes]);
  await insert("bf0000000000000a", 160 * 1048576);
  await insert("bf0000000000000a--g123", 160 * 1048576);
  await insert("bp0000000000000a", 319 * 1048576);
  await insert("bp0000000000000a--preview-1--g123", 390 * 1048576);
  const found = (await detect(db)).filter(finding => finding.check === "bot_storage");
  assert.deepEqual(found.map(finding => finding.detail?.bot), ["bf0000000000000a"]);
  assert.match(found[0]!.summary, /total 320 MB; largest store 160 MB of 400 MB per store/);
});
