import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerdAvailable, workerdBinary, workerdDistDir } from "../src/runtime/workerd-local.ts";
import { PGlite } from "@electric-sql/pglite";
import { Dispatcher, botCapacity, type BotCapacityOverride, type DispatcherOptions } from "../src/app/dispatcher.ts";
import { productOptionsFromEnv } from "../src/app/product-env.ts";
import { migrate, type Db } from "../src/db.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { FOUNDER_IDS } from "../src/app/founders.ts";
import { BOT_CAPACITY_LIMIT, BOT_CAPACITY_WARNING, OwnerNotices, botCapacityNotice } from "../src/ops/owner-notices.ts";
import { CfWorkerdExec } from "../src/runtime/cf-workerd-client.ts";
import { execWebSocketUrl, type WorkerdScopeOptions } from "../src/runtime/workerd-exec.ts";
import { PLAN_TIERS, TIER_LIMITS, type PlanTier, type TierRolloutMode } from "../src/shared/tiers.ts";
import { recordCapObserved, reportCapsObserved, setCapObservedSink, setCapWarningSink } from "../src/storage/cap-observed.ts";
import { CAPACITY_REFUSAL } from "../src/runtime/run.ts";
import { classifyFailure } from "../src/ops/heal.ts";
import { capacityErrorMessage, checkStorageCeiling, DEFAULT_MAX_STORAGE_BYTES, ShardQuotaTracker, type QuotaCheckOptions, type QuotaStorage, type SqliteCapName } from "../workerd/src/shard-quota.ts";

const jargon = /durable object|\bDO\b|sqlite|rows written|rows read|shard|full-table scan/i;
const caps = ["daily_write", "daily_read", "event_read", "storage_bytes"] as const;
const noLimits = { maxDailyRowsWritten: 0, maxDailyRowsRead: 0, maxEventRowsRead: 0 };
const emptyStorage: QuotaStorage = { sql: { exec: () => ({ toArray: () => [] }) }, transactionSync: fn => fn() };

function quotaScope(tier: PlanTier, enforceCaps?: boolean) {
  const limits = TIER_LIMITS[tier];
  return { maxDailyRowsWritten: limits.sqliteMaxDailyRowsWritten, maxDailyRowsRead: limits.sqliteMaxDailyRowsRead,
    maxEventRowsRead: limits.sqliteMaxEventRowsRead, maxStorageBytes: limits.sqliteMaxStorageBytes,
    capacityLabel: limits.capacityLabel, enforceCaps };
}

/** What dispatch scopes: as quotaScope, with the storage cap observed only where the others are enforced (ENFORCE_STORAGE_CAP). */
function dispatchedScope(tier: PlanTier, enforceCaps: boolean) {
  return { ...quotaScope(tier, enforceCaps), ...(enforceCaps ? { enforceStorage: false } : {}) };
}

for (const tier of PLAN_TIERS) {
  test(`${tier} overrides all four capacities and blocks only when explicitly enabled`, () => {
    for (const enforce of [undefined, false, true]) {
      const scope = quotaScope(tier, enforce);
      const checks: Array<[SqliteCapName, number, (tracker: ShardQuotaTracker) => void]> = [
        ["daily_write", scope.maxDailyRowsWritten, t => t.checkBeforeWrite(scope.maxDailyRowsWritten, scope)],
        ["daily_read", scope.maxDailyRowsRead, t => {
          t.recordEvent(0, scope.maxDailyRowsRead, scope);
          t.checkAfterRead(1, scope);
        }],
        ["event_read", scope.maxEventRowsRead, t => t.checkAfterRead(scope.maxEventRowsRead + 1, scope)],
        ["storage_bytes", scope.maxStorageBytes, t => t.checkStorageBytes(scope.maxStorageBytes, scope.maxStorageBytes, scope)],
      ];
      for (const [cap, limit, check] of checks) {
        const tracker = new ShardQuotaTracker(emptyStorage, noLimits);
        assert.equal(tracker.enabled, false);
        assert.ok(tracker.enabledFor(scope));
        if (enforce) {
          assert.throws(() => check(tracker), (error: Error) => {
            assert.match(error.message, new RegExp(`capacity \\(${scope.capacityLabel}\\)`));
            assert.doesNotMatch(error.message, jargon);
            assert.match(error.message, cap.startsWith("daily") ? /midnight UTC/ : /Ask camel-builder/);
            return true;
          });
        } else check(tracker);
        assert.deepEqual(tracker.drainObservations().map(o => [o.cap, o.limit, o.enforced]), [[cap, limit, enforce || undefined]]);
      }
    }
  });
}

test("warnings and limits have independent daily queues, including post-event crossings and UTC rollover", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T23:59:59Z") });
  const tracker = new ShardQuotaTracker(emptyStorage, noLimits);
  const limits = { ...noLimits, maxDailyRowsWritten: 10_000, maxDailyRowsRead: 10_000, maxEventRowsRead: 100, enforceCaps: true };
  for (const day of ["2026-11-30", "2026-12-01"]) {
    tracker.recordEvent(7900, 7900, limits);
    assert.deepEqual(tracker.drainWarnings(), []);
    tracker.recordEvent(200, 200, limits);
    tracker.checkAfterRead(80, limits);
    tracker.checkStorageBytes(80, 100, limits);
    assert.deepEqual(tracker.drainWarnings().map(o => [o.day, o.cap, o.value]),
      [[day, "daily_write", 8100], [day, "daily_read", 8100], [day, "event_read", 80], [day, "storage_bytes", 80]]);
    tracker.checkBeforeWrite(0, limits);
    tracker.checkAfterRead(100, limits); // The last allowed read can finish.
    tracker.checkStorageBytes(99, 100, limits);
    assert.deepEqual(tracker.drainWarnings(), []);
    assert.deepEqual(tracker.drainObservations(), []);
    tracker.recordEvent(1900, 1900, limits);
    assert.deepEqual(tracker.drainObservations().map(o => [o.cap, o.value]), [["daily_write", 10000], ["daily_read", 10000]]);
    assert.throws(() => tracker.checkAfterRead(101, limits), /per-event/);
    assert.throws(() => tracker.checkBeforeWrite(0, limits), /daily/);
    assert.throws(() => tracker.checkStorageBytes(100, 100, limits), /storage/);
    assert.deepEqual(tracker.drainObservations().map(o => o.cap), ["event_read", "storage_bytes"]);
    t.mock.timers.tick(1000);
  }
  tracker.checkStorageBytes(81, 100);
  tracker.resetCache();
  tracker.checkStorageBytes(82, 100);
  assert.deepEqual(tracker.drainWarnings().map(o => o.value), [82]);
});

test("an enforced daily cap lets an event that started under it finish, and refuses the next one before it writes", () => {
  const tracker = new ShardQuotaTracker(emptyStorage, noLimits);
  const limits = { ...noLimits, maxDailyRowsWritten: 100, maxDailyRowsRead: 1_000, enforceCaps: true };
  tracker.recordEvent(90, 900, limits);
  // The event crosses both daily caps part way: it is observed, not cut off, so none of its writes are left half done.
  assert.doesNotThrow(() => tracker.checkBeforeWrite(20, limits));
  assert.doesNotThrow(() => tracker.checkAfterRead(150, limits));
  assert.deepEqual(tracker.drainObservations().map(o => [o.cap, o.value, o.enforced]), [["daily_write", 110, true], ["daily_read", 1050, true]]);
  tracker.recordEvent(20, 150, limits);
  // The next event's first write and first read are refused: it saves nothing.
  assert.throws(() => tracker.checkBeforeWrite(0, limits), /daily database activity capacity/);
  assert.throws(() => tracker.checkAfterRead(1, limits), /daily database activity capacity/);
  // One event alone past the whole allowance is stopped.
  const fresh = new ShardQuotaTracker(emptyStorage, noLimits);
  assert.throws(() => fresh.checkBeforeWrite(100, limits), /daily database activity capacity/);
  assert.throws(() => fresh.checkAfterRead(1_001, limits), /daily database activity capacity/);
  // Unenforced, nothing is refused.
  assert.doesNotThrow(() => tracker.checkBeforeWrite(0, { ...limits, enforceCaps: false }));
});

test("enforceStorage false keeps the storage cap observed while the daily caps block", () => {
  const tracker = new ShardQuotaTracker(emptyStorage, noLimits);
  const scope = { ...quotaScope("free", true), enforceStorage: false };
  assert.doesNotThrow(() => tracker.checkStorageBytes(scope.maxStorageBytes, scope.maxStorageBytes, scope));
  assert.throws(() => tracker.checkBeforeWrite(scope.maxDailyRowsWritten, scope), /daily database activity capacity/);
  assert.deepEqual(tracker.drainObservations().map(o => [o.cap, o.enforced]), [["storage_bytes", undefined], ["daily_write", true]]);
  assert.throws(() => new ShardQuotaTracker(emptyStorage, noLimits).checkStorageBytes(10, 10, { ...scope, enforceStorage: true }), /storage capacity/);
});

test("every capacity refusal is recognised as the bot's own failure, never a retried host failure", () => {
  for (const cap of caps) for (const label of [undefined, "Standard", "Scale"]) {
    const error = capacityErrorMessage(cap, label);
    assert.match(error, CAPACITY_REFUSAL);
    assert.deepEqual(classifyFailure("code", error), { class: "not_fixable", kind: "capacity" });
  }
  assert.doesNotMatch("connection reset by peer", CAPACITY_REFUSAL);
});

test("daily overrides load persisted usage even with disabled defaults; zero overrides retain configured limits", () => {
  const storage: QuotaStorage = { ...emptyStorage, sql: { exec: query => ({
    toArray: () => query.includes("sqlite_schema") ? [1] : [{ rows_written: 79, rows_read: 79 }],
  }) } };
  const tracker = new ShardQuotaTracker(storage, noLimits);
  tracker.checkAfterRead(1, { maxDailyRowsRead: 100 });
  tracker.checkBeforeWrite(1, { maxDailyRowsWritten: 100 });
  assert.deepEqual(tracker.drainWarnings().map(o => [o.cap, o.value]), [["daily_read", 80], ["daily_write", 80]]);
  const configured = new ShardQuotaTracker(emptyStorage, { ...noLimits, maxEventRowsRead: 10 });
  configured.checkAfterRead(11, { maxEventRowsRead: 0 });
  assert.equal(configured.drainObservations()[0]?.limit, 10);
});

test("the platform ceiling still refuses writes with rollout off and allows reads to be accounted", () => {
  const hard = 400 * 1024 * 1024;
  assert.equal(DEFAULT_MAX_STORAGE_BYTES, hard);
  for (const enforceCaps of [undefined, false, true]) {
    const scope = quotaScope("pro", enforceCaps);
    checkStorageCeiling(hard - 1, hard, false, scope);
    checkStorageCeiling(hard, hard, true, scope);
    const message = enforceCaps ? /database storage capacity \(Scale\)/ : { message: `The database is full (${hard} bytes at most)` };
    assert.throws(() => checkStorageCeiling(hard, hard, false, scope), message);
    assert.throws(() => checkStorageCeiling(hard + 1, hard, true, scope), message);
  }
  assert.throws(() => checkStorageCeiling(hard, hard, false), /The database is full/);
  let creates = 0, rollbacks = 0;
  const storage: QuotaStorage = {
    sql: { databaseSize: hard + 1, exec(sql) { if (sql.startsWith("create table")) creates++; return { toArray: () => [] }; } },
    transactionSync(fn) { try { return fn(); } catch (error) { rollbacks++; throw error; } },
  };
  const tracker = new ShardQuotaTracker(storage, { ...noLimits, maxDailyRowsRead: 1 });
  tracker.recordEvent(0, 1);
  tracker.recordEvent(0, 1);
  assert.equal(tracker.snapshot().rowsRead, 2);
  assert.equal(rollbacks, 2);
  assert.equal(creates, 2, "a rolled-back metadata table is created on retry");
});

test("overlapping executions keep the first crossing attached to the request that made it", () => {
  const tracker = new ShardQuotaTracker(emptyStorage, noLimits);
  const scope = (): QuotaCheckOptions => ({ ...quotaScope("free"), observations: { limits: [], warnings: [] } });
  const first = scope(), other = scope();
  tracker.checkAfterRead(80_000, first);
  tracker.checkAfterRead(100_001, first);
  tracker.checkAfterRead(100_002, other);
  assert.deepEqual(tracker.drainWarnings(other), []);
  assert.deepEqual(tracker.drainObservations(other), []);
  assert.deepEqual(tracker.drainWarnings(first).map(o => o.value), [80_000]);
  assert.deepEqual(tracker.drainObservations(first).map(o => o.value), [100_001]);
});

const success = { output: ['{"ok":true}'], truncated: false, returned: { json: true, truncated: false, index: 0 } };

function binding(reply: Record<string, unknown>, requests: URL[] = []) {
  return { fetch: async (input: RequestInfo | URL) => {
    requests.push(new URL(String(input)));
    class ReplySocket extends EventTarget {
      accept() {}
      close() {}
      send(data: string) {
        const { id } = JSON.parse(data);
        this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "response", id, ...reply }) }));
      }
    }
    return { status: 101, webSocket: new ReplySocket() } as unknown as Response;
  } };
}

test("both transports serialize tier fields and keep reporting context private; Cloudflare reports success and error replies", async t => {
  const scope = quotaScope("plus", false);
  const capReport = { owner: "private-owner", node: "private-node" };
  const expected = { ...Object.fromEntries(Object.entries(scope).map(([key, value]) => [key, String(value)])), enforceCaps: "0", shard: "bot" };
  assert.deepEqual(Object.fromEntries(new URL(execWebSocketUrl("https://runtime.test", { shard: "bot", ...scope, capReport })).searchParams), expected);
  const seen: string[] = [];
  setCapObservedSink((bot, o) => seen.push(`${bot}:${o.level}:${o.cap}`));
  setCapWarningSink((bot, o) => seen.push(`${bot}:${o.level}:${o.cap}`));
  t.after(() => { setCapObservedSink(null); setCapWarningSink(null); });
  for (const failed of [false, true]) {
    const bot = failed ? "failed" : "bot";
    const row = { limit: 10, value: 10, day: "2026-11-29" };
    const observations = { capsObserved: [{ ...row, cap: "daily_read" }], warningObserved: [{ ...row, cap: "event_read" }] };
    const urls: URL[] = [];
    const exec = new CfWorkerdExec({ ...scope, capReport, fetcher: binding(failed ? { error: "capacity reached", ...observations }
      : { result: { ...success, ...observations } }, urls) });
    const guest = exec.scoped({ shard: bot, enforceCaps: failed }).open();
    const received = new Promise((resolve, reject) => guest.listen(resolve, reject));
    guest.send({ type: "request", id: "exec", method: "execute", params: {} });
    await received;
    guest.end();
    exec.close();
    assert.deepEqual(Object.fromEntries(urls[0].searchParams), { ...expected, shard: bot, enforceCaps: failed ? "1" : "0" });
  }
  assert.deepEqual(seen, ["bot:limit:daily_read", "bot:warning:event_read", "failed:limit:daily_read", "failed:warning:event_read"]);
});

function dispatcherFixture(owner: string | null, mode: TierRolloutMode | undefined, resolvePlanTier: DispatcherOptions["resolvePlanTier"], team?: string[], serverStorage = false,
  overrides: { capacity?: BotCapacityOverride | null; all_bots?: BotCapacityOverride | null } = {}) {
  const scopes: WorkerdScopeOptions[] = [];
  const executor = new CfWorkerdExec({ fetcher: binding({ result: success }) });
  const db = { query: async (sql: string) => ({ rows: sql.includes("bot_capacity_overrides") ? [{ owner, capacity: null, all_bots: null, ...overrides }] : [] }) };
  const store = { open: async (bot: string) => ({ bot, backlog: 0, queued: 0, waitingIn: () => 0, sql: {},
    migrate: async () => {}, beginEvent: async () => {}, commitEvent: async () => ({ wrote: false }), abortEvent() {} }) };
  const manifest = serverStorage ? { storage: "server" } : {};
  const dispatcher = new Dispatcher({ db, store, node: "test-node", tierCapacity: mode, team, resolvePlanTier,
    pool: { scoped: (scope: WorkerdScopeOptions) => { scopes.push(scope); return executor.scoped(scope); } },
    versions: { releasedMetadata: async () => ({ version: 1, ...manifest }), shared: async () => ({ bot: "bot", version: 1, script: "", manifest }) },
    discord: { rest: new DiscordRest({ token: "test" }), directory: { bot: async () => null } },
  } as unknown as DispatcherOptions);
  const dispatch = async () => {
    const result = await dispatcher.dispatch({ kind: "member", action: "join", bot: "bot", at: Date.now(), guild: "123",
      channel: null, user: { id: "1", name: "member" }, member: { bot: false } });
    assert.ok(result.ran && result.outcome.ok, JSON.stringify(result));
    return scopes.at(-1);
  };
  return { db, dispatch, executor };
}

test("live dispatch resolves the tier and rollout for the execution pool", async () => {
  const cases: Array<[PlanTier, TierRolloutMode, string | null, boolean, string[]?]> = [
    ["free", "on", null, false],
    ["free", "on", "ordinary", true],
    ["free", "off", FOUNDER_IDS[0], false], ["plus", "team", "ordinary", false], ["pro", "on", "ordinary", true],
    ["free", "team", "pw_team", true], ["plus", "team", "pwXteam", false], ["plus", "team", "custom", true, ["custom"]],
    // The founders' bots are never capped (src/app/founders.ts), even in the team or with caps on for everyone.
    ["pro", "team", FOUNDER_IDS[0], false], ["free", "team", FOUNDER_IDS[1], false, [FOUNDER_IDS[1]]], ["plus", "on", FOUNDER_IDS[2], false],
  ];
  for (const [tier, mode, owner, enforce, team] of cases) {
    const { dispatch, db, executor } = dispatcherFixture(owner, mode, async id => { assert.equal(id, owner); return tier; }, team);
    assert.deepEqual(await dispatch(), { shard: "bot", nativeSql: true, ...dispatchedScope(tier, enforce), capReport: { db, owner, node: "test-node" } });
    executor.close();
  }
});

test("the team's overrides raise one bot's caps, lift its enforcement, or turn enforcement off for every bot", async () => {
  const cases: Array<[PlanTier, { capacity?: BotCapacityOverride | null; all_bots?: BotCapacityOverride | null }, PlanTier, boolean]> = [
    ["free", {}, "free", true],
    ["free", { capacity: "plus" }, "plus", true],
    ["free", { capacity: "pro" }, "pro", true],
    // An override never lowers a bot below its owner's plan.
    ["pro", { capacity: "plus" }, "pro", true],
    ["plus", { capacity: "observe" }, "plus", false],
    // The '*' row is the rollback switch: everyone observed, raised caps kept.
    ["free", { all_bots: "observe" }, "free", false],
    ["free", { capacity: "pro", all_bots: "observe" }, "pro", false],
  ];
  for (const [tier, overrides, expectedTier, enforce] of cases) {
    const { dispatch, db, executor } = dispatcherFixture("ordinary", "on", async () => tier, undefined, false, overrides);
    assert.deepEqual(await dispatch(), { shard: "bot", nativeSql: true, ...dispatchedScope(expectedTier, enforce), capReport: { db, owner: "ordinary", node: "test-node" } },
      JSON.stringify({ tier, overrides }));
    executor.close();
  }
  // Overrides never make a founder's bot enforced, and do nothing while the rollout is off.
  assert.deepEqual(botCapacity({ owner: FOUNDER_IDS[0], tier: "free", capacity: "plus" }, "on", []), { tier: "plus", enforceCaps: false });
  assert.deepEqual(botCapacity({ owner: "ordinary", tier: "free", capacity: "pro" }, "off", []), { tier: "pro", enforceCaps: false });
});

test("with TIER_GATES on, server dispatch observes Free caps until TIER_CAPACITY covers the owner", async t => {
  for (const key of ["TIER_GATES", "TIER_CAPACITY"]) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  process.env.TIER_GATES = "on";
  delete process.env.TIER_CAPACITY;
  const { dispatch, db, executor } = dispatcherFixture("pw_owner", undefined, async () => "free", undefined, true);
  t.after(() => executor.close());
  const expected = { shard: "bot--g123", nativeSql: true, capReport: { bot: "bot", owner: "pw_owner", db, node: "test-node" } };
  assert.deepEqual(await dispatch(), { ...expected, ...dispatchedScope("free", false) });
  process.env.TIER_CAPACITY = "team";
  assert.deepEqual(await dispatch(), { ...expected, ...dispatchedScope("free", true) });
});

test("tier lookup failure allows dispatch and retries; a cached tier refreshes after 60 seconds", async t => {
  let at = Date.now(), calls = 0;
  t.mock.method(Date, "now", () => at);
  const { dispatch, executor } = dispatcherFixture("owner", "on", async () => {
    calls++;
    if (calls === 1) throw new Error("database unavailable");
    return calls === 2 ? "plus" : "pro";
  });
  const fallback = await dispatch();
  assert.equal(fallback?.capacityLabel, "Standard");
  assert.equal(fallback?.enforceCaps, false);
  assert.equal((await dispatch())?.capacityLabel, "High");
  assert.equal((await dispatch())?.capacityLabel, "High");
  at += 60_000;
  assert.equal((await dispatch())?.capacityLabel, "Scale");
  assert.equal(calls, 3);
  executor.close();
});

test("each tier and cap has plain owner copy and accurate upgrade or cleanup guidance", () => {
  for (const tier of PLAN_TIERS) for (const cap of caps) for (const level of ["warning", "limit"] as const) {
    for (const enforced of [true, false]) {
      const notice = botCapacityNotice({ bot: "a", botName: "Maple", cap, level, tier, enforced }, "https://bots.example");
      assert.doesNotMatch([notice.subject, notice.html, notice.text].join(" "), jargon);
      assert.match(notice.text, new RegExp(level === "warning" ? "80%" : "100%"));
      assert.ok(notice.text.includes(TIER_LIMITS[tier].capacityLabel));
      assert.ok(notice.text.includes("https://bots.example/bots/a"));
      if (enforced) assert.match(notice.text, tier === "pro" ? /optimize/ : cap === "storage_bytes" ? /4× storage/ : /5×/);
      else assert.doesNotMatch(notice.text, /upgrade|optimize/i);
      assert.equal(/are paused|could not finish/.test(notice.text), level === "limit" && enforced);
      // How to upgrade: the plans page, wherever an upgrade is offered.
      assert.equal(notice.text.includes("https://bots.example/credits"), enforced && tier !== "pro");
      // The usage, in words, when the observation recorded it.
      const measured = botCapacityNotice({ bot: "a", botName: "Maple", cap, level, tier, enforced, value: 12_345_678, limit: 10_000_000 }, "https://bots.example");
      assert.doesNotMatch([measured.subject, measured.html, measured.text].join(" "), jargon);
      assert.match(measured.text, cap === "storage_bytes" ? /12 MB.*10 MB/ : /12,345,678.*10,000,000/);
      assert.ok(measured.text.includes(TIER_LIMITS[tier].name));
    }
  }
});

test("capacity events, metrics and deliveries share incident identity across both thresholds", async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const query = async (sql: string, params?: unknown[]) => {
    const result = params ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
  await migrate(db);
  // The claim and the event are written in the background, as the node does: wait for them where the test reads.
  const pending: Promise<unknown>[] = [];
  const written = () => Promise.all(pending.splice(0));
  const ctx = { owner: "owner", node: "node", db, background: (work: Promise<unknown>) => { pending.push(work); } };
  setCapObservedSink(null);
  setCapWarningSink(null);
  t.after(() => { setCapObservedSink(null); setCapWarningSink(null); });
  const day = new Date().toISOString().slice(0, 10);
  const rows = caps.map(cap => ({ cap, limit: 100, value: 101, day, enforced: true }));
  const warnings = rows.map(({ cap, limit, day }) => ({ cap, limit, value: 80, day }));
  takeLimitHits();
  for (let i = 0; i < 2; i++) reportCapsObserved("metrics", rows, warnings, ctx);
  await written();
  assert.deepEqual(takeLimitHits().map(hit => [hit.limit, hit.bot, hit.owner, hit.value, hit.n]), [
    "bot_capacity_writes", "bot_capacity_reads", "bot_capacity_event_reads", "bot_capacity_storage",
  ].map(name => [name, "metrics", "owner", 100, 1]));
  const events = await db.query("select kind, node, detail from ops_events where subject='metrics' order by id");
  assert.deepEqual(events.rows, [...rows.map(o => ({ ...o, level: "limit" })), ...warnings.map(o => ({ ...o, level: "warning" }))]
    .map(detail => ({ kind: "sqlite_cap_observed", node: "node", detail })));

  const sinkCalls: string[] = [];
  setCapObservedSink((bot, o) => sinkCalls.push(`${bot}:${o.level}`));
  setCapWarningSink((bot, o) => sinkCalls.push(`${bot}:${o.level}`));
  reportCapsObserved("with-sink", rows.slice(0, 1), warnings.slice(0, 1), ctx);
  await written();
  assert.deepEqual(sinkCalls, ["with-sink:limit", "with-sink:warning"]);
  assert.deepEqual((await db.query("select detail->>'level' as level from ops_events where subject='with-sink'")).rows, [{ level: "warning" }]);
  setCapObservedSink(null);
  setCapWarningSink(null);

  const dms: string[] = [], emails: string[] = [];
  const team = ["Birch", "Quiet", "Paused", FOUNDER_IDS[0]];
  const deliver = (mode: TierRolloutMode) => new OwnerNotices({ db, ownership: {} as never, publicUrl: "https://bots.example", send: true,
    tierCapacity: { mode, team },
    rest: { post: async (path: string, input: { body: { content: string } }) => {
      if (path === "/users/@me/channels") return { id: "test-channel" };
      dms.push(input.body.content); return {};
    } } as unknown as DiscordRest,
    mail: { from: "camel@example.org", mailer: { send: async message => { emails.push(message.text); } } },
  }).deliverCapacityNotices();
  async function addBot(bot: string, optOut = false) {
    await db.query("insert into users(id,name,email,notify_offline) values($1,$1,$2,$3)", [bot, bot + "@example.org", !optOut]);
    await db.query("insert into discord_bots(bot,name,manifest) values($1,$1,'{}')", [bot]);
    await db.query("insert into app_bots(bot,owner) values($1,$1)", [bot]);
  }
  await addBot("Maple");
  reportCapsObserved("Maple--g123", [], [warnings[0]], { ...ctx, bot: "Maple" });
  await written();
  assert.equal(await deliver("off"), 0, "observe-only warnings stay internal");
  assert.equal(await deliver("on"), 2);
  assert.equal(await deliver("on"), 0);
  assert.match(dms[0], /Maple reached 80% of its daily database activity capacity/);
  reportCapsObserved("Maple--g456", [rows[0]], [], { ...ctx, bot: "Maple" });
  await written();
  assert.equal(await deliver("off"), 0, "a queued enforced limit stays silent after rollback");
  assert.equal(await deliver("on"), 2);
  assert.match(dms[1], /new database actions are paused until midnight UTC/);
  assert.deepEqual(emails.map(s => s.trimEnd()), dms);
  assert.equal(await deliver("on"), 0);

  await addBot("Birch");
  await addBot("Oak");
  const observed = { cap: "daily_write", limit: 100, value: 101, day };
  reportCapsObserved("Oak", [observed], [], ctx);
  await written();
  assert.deepEqual((await db.query("select detail from ops_events where kind='sqlite_cap_observed' and subject='Oak'")).rows,
    [{ detail: { ...observed, level: "limit" } }]);
  await addBot("Quiet", true);
  await addBot("Paused");
  await addBot(FOUNDER_IDS[0]);
  await db.query("update app_bots set paused=true where bot='Paused'");
  for (const bot of team) {
    reportCapsObserved(bot, [], [warnings[3]], ctx);
    await written();
    // Previous hosts wrote limit events without level, day or enforcement metadata.
    await db.query("insert into ops_events(kind,subject,detail) values('sqlite_cap_observed',$1,$2)", [bot, { cap: "storage_bytes" }]);
  }
  assert.equal(await deliver("team"), 2);
  assert.match(dms[2], /Birch reached 100% of its database storage capacity/);
  assert.doesNotMatch(dms[2], /paused|upgrade/i);
  await db.query("delete from ops_events where subject='Birch' and not detail ? 'level'");
  await db.query("update permission_notices set at=now()-interval '7 hours'");
  assert.equal(await deliver("team"), 0, "a delivered limit supersedes the remaining warning");
  const history = await db.query("select bot, kind, incident, result from permission_notices where via='dm' order by bot, id");
  assert.deepEqual(history.rows, [
    { bot: "Birch", kind: BOT_CAPACITY_LIMIT, incident: day + ":storage_bytes", result: "sent" },
    { bot: "Maple", kind: BOT_CAPACITY_WARNING, incident: day + ":daily_write", result: "sent" },
    { bot: "Maple", kind: BOT_CAPACITY_LIMIT, incident: day + ":daily_write", result: "sent" },
    { bot: "Quiet", kind: BOT_CAPACITY_LIMIT, incident: day + ":storage_bytes", result: "skipped" },
  ]);
  assert.doesNotMatch([...emails, ...dms].join(" "), jargon);
});

// The workerd test handler calls the built worker over an in-process service binding.
test("native execution returns crossings on successful writes, guest errors and commit rollback", {
  skip: !workerdAvailable({ WORKERD_BIN: process.env.WORKERD_BIN }) ? "requires a built workerd bundle and binary" : false,
}, async t => {
  const { dispatch, executor } = dispatcherFixture("owner", productOptionsFromEnv({ TIER_GATES: "on" }).tierCapacity, async () => "free");
  t.after(() => executor.close());
  const scope = await dispatch();
  assert.ok(scope);
  const freeParams = Object.fromEntries(new URL(execWebSocketUrl("https://runtime.test", scope)).searchParams);
  const dir = await mkdtemp(join(tmpdir(), "tiered-sqlite-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  await mkdir(join(dir, "storage"));
  for (const asset of ["worker.js", "quickjs.wasm"]) await copyFile(join(workerdDistDir(), asset), join(dir, asset));
  await writeFile(join(dir, "test.capnp"), `using W = import "/workerd/workerd.capnp";
    const config :W.Config = (services = [
      (name = "test", worker = (compatibilityDate = "2026-04-01",
        modules = [(name = "test.js", esModule = embed "test.js")], bindings = [(name = "RUNTIME", service = "runtime")])),
      (name = "runtime", worker = (compatibilityDate = "2026-04-01", modules = [
        (name = "worker.js", esModule = embed "worker.js"), (name = "quickjs.wasm", wasm = embed "quickjs.wasm")],
        durableObjectNamespaces = [(className = "BotShardDO", uniqueKey = "capacity-test", enableSql = true)],
        durableObjectStorage = (localDisk = "disk"), bindings = [
          (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
          (name = "WORKERD_AUTH_TOKEN", text = "test-token")])),
      (name = "disk", disk = (path = "storage", writable = true))]);`);
  await writeFile(join(dir, "test.js"), `
    export default { async test(_ctrl, env) {
      function check(ok, result) { if (!ok) throw new Error(JSON.stringify(result)); }
      async function execute(shard, params, code) {
        const query = new URLSearchParams({ nativeSql: "1", shard, ...params });
        const res = await env.RUNTIME.fetch("https://runtime/v1/exec?" + query, { headers: { Upgrade: "websocket", Authorization: "Bearer test-token" } });
        const ws = res.webSocket;
        if (!ws) throw new Error(await res.text());
        ws.accept();
        const response = new Promise((resolve, reject) => {
          ws.addEventListener("message", event => {
            const msg = JSON.parse(event.data);
            if (msg.type === "response" && msg.id === "run") resolve(msg);
          });
          ws.addEventListener("close", () => reject(new Error("closed before result")));
        });
        ws.send(JSON.stringify({ type: "request", id: "run", method: "execute", params: { code, tools: ["sql_exec", "sql_query"] } }));
        return response;
      }
      const create = 'await tools.sql_exec({sql:"create table data (n integer)"})';
      const insert = 'await tools.sql_exec({sql:"insert into data values (1)"})';
      for (const directWrites of ["0", "1"]) {
        const shard = "soft-" + directWrites;
        // Use the dispatched Free scope with small limits so a few rows cross them.
        const params = { ...${JSON.stringify(freeParams)}, shard, directWrites, maxStorageBytes: "1", maxDailyRowsWritten: "1",
          maxDailyRowsRead: "1", maxEventRowsRead: "1" };
        const first = await execute(shard, params, create);
        check(first.result?.sqlWrote && first.result.capsObserved?.some(o => o.cap === "storage_bytes" && !o.enforced), first);
        const next = await execute(shard, params, 'return await tools.sql_exec({sql:"insert into data values (1),(2)"})');
        check(next.result?.sqlWrote, next);
        const read = await execute(shard, params, 'return await tools.sql_query({sql:"select n from data order by n"})');
        check(JSON.parse(read.result.output[read.result.returned.index]).length === 2, read);
        const removed = await execute(shard, params, 'return await tools.sql_exec({sql:"delete from data"})');
        check(removed.result?.sqlWrote && JSON.parse(removed.result.output[removed.result.returned.index]).changes === 2, removed);
        const observed = [first, next, read, removed].flatMap(msg => msg.result.capsObserved ?? []);
        check(observed.length === 4 && observed.every(o => !o.enforced) &&
          ["storage_bytes", "daily_write", "daily_read", "event_read"].every(cap => observed.some(o => o.cap === cap)), observed);
        const hard = await execute("gated-" + directWrites, { directWrites, enforceCaps: "1", capacityLabel: "Standard", maxStorageBytes: "1" }, create);
        check(hard.error?.includes("database storage capacity (Standard)") && hard.capsObserved?.[0].enforced, hard);
      }
      for (const [param, cap] of [["maxEventRowsRead", "event_read"], ["maxDailyRowsRead", "daily_read"]]) {
        for (const gate of ["0", "1"]) {
          const shard = cap + gate;
          // Initialize the quota table before measuring storage for the read-only event.
          const init = await execute(shard, { maxDailyRowsWritten: "1" }, create + '; return await tools.sql_exec({sql:"insert into data values(1),(2),(3)"})');
          check(init.result?.sqlWrote, init);
          const read = await execute(shard, { readOnly: "1", enforceCaps: gate, [param]: "2",
            maxStorageBytes: String(Math.ceil(init.result.databaseSizeBytes / 0.85)), capacityLabel: "Scale" },
            'return await tools.sql_query({sql:"select n from data"})');
          const report = gate === "1" ? read : read.result;
          check(report?.capsObserved?.some(o => o.cap === cap && !!o.enforced === (gate === "1")), read);
          check(report.warningObserved?.some(o => o.cap === "storage_bytes"), read);
          check(gate === "0" || read.error.includes("activity capacity (Scale)"), read);
        }
      }
      const selectRows = 'return await tools.sql_query({sql:"select n from data"})';
      const enforced = { directWrites: "1", enforceCaps: "1", capacityLabel: "Standard" };
      const seed = await execute("exhausted", {}, create + "; return " + insert);
      check(seed.result?.sqlWrote && seed.result.sqlStats.stmts === 2, seed);
      const exhausted = { ...enforced, maxDailyRowsRead: "1" };
      const lastRead = await execute("exhausted", exhausted, selectRows);
      check(JSON.parse(lastRead.result.output[lastRead.result.returned.index]).length === 1, lastRead);
      check(lastRead.result?.capsObserved?.some(o => o.cap === "daily_read"), lastRead);
      const refused = await execute("exhausted", exhausted, insert + ";" + selectRows);
      check(refused.error?.includes("daily database activity capacity"), refused);
      const unchanged = await execute("exhausted", {}, selectRows);
      check(JSON.parse(unchanged.result.output[unchanged.result.returned.index]).length === 1, unchanged);

      for (const directWrites of ["0", "1"]) {
        const shard = "bulk-" + directWrites;
        const init = await execute(shard, {}, create);
        check(init.result?.sqlWrote, init);
        const bulk = await execute(shard, { ...enforced, directWrites, maxDailyRowsWritten: "2" },
          'return await tools.sql_exec({sql:"insert into data values (1),(2),(3)"})');
        check(bulk.error?.includes("daily database activity capacity"), bulk);
        const empty = await execute(shard, {}, selectRows);
        check(JSON.parse(empty.result.output[empty.result.returned.index]).length === 0, empty);
      }
      const setup = await execute("commit", {}, create);
      check(setup.result?.sqlWrote, setup);
      const bytes = setup.result.databaseSizeBytes;
      const failed = await execute("commit", { directWrites: "0", maxDailyRowsWritten: "1", enforceCaps: "1",
        maxStorageBytes: String(Math.ceil(bytes / 0.85)), capacityLabel: "High" }, insert + "; return " + insert);
      check(failed.error?.includes("daily database activity capacity (High)"), failed);
      check(failed.capsObserved?.some(o => o.cap === "daily_write" && o.enforced), failed);
      check(failed.warningObserved?.some(o => o.cap === "storage_bytes"), failed);
      const saved = await execute("commit", {}, 'return await tools.sql_query({sql:"select count(*) as saved from data"})');
      check(JSON.parse(saved.result.output[saved.result.returned.index])[0].saved === 0, saved);
    } };`);
  execFileSync(workerdBinary()!, ["test", "test.capnp", "test"], { cwd: dir, timeout: 20_000, stdio: "pipe" });
});

test("a cap hit writes one ops event per bot, cap, level and UTC day however many isolates and nodes see it", async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const query = async (sql: string, params?: unknown[]) => {
    const result = params ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
    return { rows: result.rows, rowCount: result.affectedRows || result.rows.length };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
  await migrate(db);
  const hit = { cap: "daily_write", limit: 100, value: 101, day: "2026-11-30", enforced: true };
  // Many isolates, each with an empty memory: the same observation reaches the database from all of them.
  await Promise.all([1, 2, 3, 4, 5].map(i => recordCapObserved(db, "busy", { ...hit, level: "limit" }, `node-${i}`)));
  await recordCapObserved(db, "busy", { ...hit, level: "warning", value: 80 }, "node-1");
  await recordCapObserved(db, "busy", { ...hit, cap: "daily_read" }, "node-1");
  await recordCapObserved(db, "busy", { ...hit, day: "2026-12-01" }, "node-1");
  await recordCapObserved(db, "other", hit, "node-1");
  const events = await db.query("select subject, detail->>'cap' as cap, detail->>'level' as level, detail->>'day' as day from ops_events where kind = 'sqlite_cap_observed' order by id");
  assert.equal(events.rows.length, 5);
  assert.equal(events.rows.filter((row: { subject: string; cap: string; day: string; level: string | null }) => row.subject === "busy" && row.cap === "daily_write" && row.day === "2026-11-30" && row.level === "limit").length, 1);
  assert.equal((await db.query("select count(*)::int as n from cap_observed_days")).rows[0].n, 5);
});
