import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CfWorkerdClient, CfWorkerdHttpError } from "../src/runtime/cf-workerd-client.ts";
import { ShardQuotaTracker, type SqliteCapObservation } from "../workerd/src/shard-quota.ts";

// Stub Cloudflare Workers runtime & QuickJS WASM imports so Node 22 can directly import
// and unit-test `checkSqlStatement`, `NativeSqlSession`, and `BotShardDO` from `workerd/src/bot-shard-do.ts`.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }
    if (specifier === "./quickjs-engine.ts" || specifier.endsWith("/quickjs-engine.ts")) {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export function attachExecWebSocket() { throw new Error('stub'); }",
      };
    }
    return nextResolve(specifier, context);
  },
});

interface BotShardDoExports {
  checkSqlStatement(
    sql: string,
    readOnly: boolean,
    opts?: { trusted?: boolean; objectExists?: (type: string, name: string) => boolean },
  ): { isWrite: boolean; isQuery: boolean; readOnlyNoop?: boolean };
  NativeSqlSession: new (
    storage: FakeDoStorage,
    opts?: {
      readOnly?: boolean;
      trusted?: boolean;
      maxStorageBytes?: number;
      directWrites?: boolean;
      compactDeliveries?: boolean;
      quota?: ShardQuotaTracker;
    },
  ) => {
    exec(sql: string, rawParams?: unknown[]): Promise<{ changes: number; lastInsertRowid: number | null }>;
    query(sql: string, rawParams?: unknown[]): Promise<Record<string, unknown>[]>;
    batch(
      statements: ReadonlyArray<{ sql: string; params?: unknown[] }>,
    ): Promise<Array<{ rows: Record<string, unknown>[]; changes: number; lastInsertRowid: number | null }>>;
    begin(): Promise<number>;
    commit(depth?: number): Promise<null>;
    rollback(depth?: number): Promise<null>;
    commitEvent(options?: { delivery?: string; deliveriesReady?: boolean; pruneDeliveries?: boolean }): {
      wrote: boolean;
      deliveryRecorded: boolean;
    };
    hasCommittedWrites(): boolean;
    abortAll(): void;
    stats(): {
      stmts: number;
      rowsRead: number;
      rowsWritten: number;
      dryRowsWritten: number;
      deliveryRowsWritten: number;
    };
  };
  BotShardDO: new (
    ctx: { storage: FakeDoStorage },
    env: Record<string, string | undefined>,
  ) => {
    fetch(request: Request): Promise<Response>;
    createExecSession(opts: {
      shardId?: string;
      nativeSql: boolean;
      readOnly: boolean;
      maxStorageBytes: number;
      delivery?: string;
      directWrites: boolean;
      memoryLimitBytes?: number;
    }): {
      onBeforeExecute?: (
        signal: AbortSignal,
        notifyQueued: () => void,
      ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
      onAfterExecute?: (
        outcome:
          | { ok: true; result: Record<string, unknown> }
          | { ok: false; error: unknown },
      ) => Promise<void> | void;
      interceptTool?: (name: string, rawArgs: unknown) => Promise<unknown> | undefined;
      onCleanup?: () => Promise<void> | void;
    };
  };
}

interface FakeSqlCursor extends Iterable<Record<string, unknown>> {
  toArray(): Record<string, unknown>[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

interface FakeDoStorage {
  sql: {
    exec(query: string, ...bindings: unknown[]): FakeSqlCursor;
    readonly databaseSize: number;
  };
  transactionSync<T>(fn: () => T): T;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
  deleteAll(): Promise<void>;
}

/**
 * In-memory `node:sqlite` adapter implementing the `DurableObjectStorage` SQLite surface
 * (`sql.exec`, `cursor.rowsRead`, `cursor.rowsWritten`, `sql.databaseSize`, `transactionSync`).
 */
function makeSqliteStorage(opts: { readMultiplier?: number } = {}): { db: DatabaseSync; storage: FakeDoStorage } {
  const db = new DatabaseSync(":memory:");
  const readMultiplier = opts.readMultiplier ?? 1;
  let txDepth = 0;

  const storage: FakeDoStorage = {
    sql: {
      exec(query: string, ...bindings: unknown[]): FakeSqlCursor {
        const stmt = db.prepare(query);
        const params = bindings as SQLInputValue[];
        const trimmed = query.trim().toUpperCase();
        const returnsRows =
          trimmed.startsWith("SELECT") ||
          trimmed.startsWith("PRAGMA") ||
          trimmed.startsWith("VALUES") ||
          trimmed.startsWith("WITH") ||
          trimmed.startsWith("EXPLAIN") ||
          trimmed.includes("RETURNING");

        let rows: Record<string, unknown>[] = [];
        let rowsRead = 0;
        let rowsWritten = 0;

        if (returnsRows) {
          const beforeChanges = Number(
            (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
          );
          rows = stmt.all(...params) as Record<string, unknown>[];
          const afterChanges = Number(
            (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n,
          );
          rowsWritten = Math.max(0, afterChanges - beforeChanges);
          rowsRead = Math.max(rows.length, rowsWritten > 0 ? 0 : 1) * readMultiplier;
        } else {
          const info = stmt.run(...params);
          rowsWritten = Number(info.changes ?? 0);
          if (rowsWritten === 0 && /^(CREATE|DROP|ALTER)\b/.test(trimmed)) {
            rowsWritten = 1;
          }
          rowsRead = 0;
        }

        return {
          toArray: () => rows,
          [Symbol.iterator]: () => rows[Symbol.iterator](),
          rowsRead,
          rowsWritten,
        };
      },
      get databaseSize(): number {
        const pageCount = Number((db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count ?? 0);
        const pageSize = Number((db.prepare("PRAGMA page_size").get() as { page_size: number }).page_size ?? 4096);
        return pageCount * pageSize;
      },
    },
    transactionSync<T>(fn: () => T): T {
      const sp = `sp_${++txDepth}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        throw err;
      } finally {
        txDepth--;
      }
    },
    async getAlarm() {
      return null;
    },
    async deleteAlarm() {},
    async deleteAll() {},
  };

  return { db, storage };
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const botShardDoUrl = pathToFileURL(path.resolve(__dirname, "../workerd/src/bot-shard-do.ts")).href;
const { checkSqlStatement, NativeSqlSession, BotShardDO } = (await import(botShardDoUrl)) as BotShardDoExports;

describe("BotShardDO SQL single-statement guard (BEGIN bypass fix)", () => {
  it("rejects multi-statement smuggling via bare BEGIN alias in SELECT and readOnly mode", () => {
    assert.throws(
      () => checkSqlStatement("SELECT 1 AS begin; INSERT INTO items VALUES (1)", false),
      /Run one statement per call/,
    );
    assert.throws(
      () => checkSqlStatement("SELECT 1 AS begin; INSERT INTO items VALUES (1)", true),
      /Run one statement per call/,
    );
    assert.throws(
      () => checkSqlStatement("SELECT 1 AS begin; SELECT 2", false),
      /Run one statement per call/,
    );
    assert.throws(
      () => checkSqlStatement("SELECT CASE WHEN 1 THEN 1; INSERT INTO items VALUES (1) END", false),
      /Run one statement per call/,
    );
  });

  it("allows CREATE [TEMP|TEMPORARY] TRIGGER bodies with inner semicolons and CASE...END, but rejects trailing statements", () => {
    const simpleTrigger =
      "CREATE TRIGGER trg_log AFTER INSERT ON items BEGIN INSERT INTO audit VALUES (NEW.id); UPDATE counts SET n = n + 1; END;";
    const checked = checkSqlStatement(simpleTrigger, false);
    assert.equal(checked.isWrite, true);

    const caseTrigger =
      "CREATE TRIGGER trg_case AFTER INSERT ON items BEGIN INSERT INTO audit VALUES (CASE WHEN NEW.id > 0 THEN 1 ELSE 0 END); UPDATE counts SET n = n + 1; END";
    assert.equal(checkSqlStatement(caseTrigger, false).isWrite, true);

    const tempTrigger =
      "CREATE TEMP TRIGGER trg_tmp AFTER INSERT ON items BEGIN INSERT INTO audit VALUES (NEW.id); END";
    assert.equal(checkSqlStatement(tempTrigger, false, { trusted: true }).isWrite, true);
    assert.throws(
      () => checkSqlStatement(tempTrigger, false, { trusted: false }),
      /temporary objects are not permitted/,
    );

    // Bare `AS begin` inside trigger body or WHEN clause must NOT inflate nesting depth to smuggle a trailing statement!
    assert.throws(
      () =>
        checkSqlStatement(
          "CREATE TRIGGER trg_smuggle AFTER INSERT ON items BEGIN SELECT 1 AS begin; END; INSERT INTO items VALUES (99)",
          false,
        ),
      /Run one statement per call/,
    );
    assert.throws(
      () =>
        checkSqlStatement(
          "CREATE TRIGGER trg_when AFTER INSERT ON items WHEN (SELECT 1 AS begin) BEGIN INSERT INTO audit VALUES (1); END; DROP TABLE items",
          false,
        ),
      /Run one statement per call/,
    );
    // Semicolons inside string literals and trailing semicolons remain valid.
    assert.equal(checkSqlStatement("SELECT 'a;b';;;", true).isQuery, true);
  });

  it("blocks single-quoted host tables and temp schema qualifiers in DML/DDL", () => {
    assert.throws(
      () => checkSqlStatement("DELETE FROM '_camel_deliveries'", false),
      /cannot modify host table _camel_deliveries/,
    );
    assert.throws(
      () => checkSqlStatement("UPDATE '_camel_quota' SET rows_written = 0", false),
      /cannot modify host table _camel_quota/,
    );
    assert.throws(
      () => checkSqlStatement("DROP TABLE '_camel_migrations'", false),
      /cannot modify host table _camel_migrations/,
    );
    assert.throws(
      () => checkSqlStatement("INSERT INTO 'main'.'_camel_deliveries' (id, at) VALUES ('x', 1)", false),
      /cannot modify host table _camel_deliveries/,
    );
    assert.throws(
      () => checkSqlStatement("ALTER TABLE items RENAME TO '_camel_hijack'", false),
      /cannot modify host table _camel_hijack/,
    );
    assert.throws(
      () => checkSqlStatement("CREATE TABLE 'temp'.t (x INT)", false),
      /temporary objects are not permitted/,
    );
    assert.throws(
      () => checkSqlStatement("CREATE TABLE 'temporary'.'t' (x INT)", false),
      /temporary objects are not permitted/,
    );
  });
});

describe("NativeSqlSession staged quota checks (batch, exec/query, rollback, commitEvent)", () => {
  it("staged batch() enforces checkBeforeWrite and checkAfterRead inside transactions and non-directWrites mode", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    for (let i = 1; i <= 10; i++) {
      storage.sql.exec("INSERT INTO items (id, val) VALUES (?, ?)", i, `v${i}`);
    }

    const quota = new ShardQuotaTracker(storage, {
      maxDailyRowsWritten: 3,
      maxDailyRowsRead: 100,
      maxEventRowsRead: 5,
    });

    const writeChecks: number[] = [];
    const readChecks: number[] = [];
    const origCheckWrite = quota.checkBeforeWrite.bind(quota);
    const origCheckRead = quota.checkAfterRead.bind(quota);
    quota.checkBeforeWrite = (n: number) => {
      writeChecks.push(n);
      return origCheckWrite(n);
    };
    quota.checkAfterRead = (n: number) => {
      readChecks.push(n);
      return origCheckRead(n);
    };

    // Inside an explicit transaction (savepoints.length > 0), batch() takes the staged path even with directWrites: true.
    const session = new NativeSqlSession(storage, { directWrites: true, quota });
    await session.begin();
    await session.batch([
      { sql: "INSERT INTO items (id, val) VALUES (11, 'a'), (12, 'b')" },
      { sql: "INSERT INTO items (id, val) VALUES (13, 'c')" },
      { sql: "INSERT INTO items (id, val) VALUES (14, 'd')" },
      { sql: "SELECT * FROM items" },
    ]);

    // CheckBeforeWrite saw progressive staged writes within the batch: 0, 2, 3!
    assert.deepEqual(writeChecks, [0, 2, 3]);
    assert.ok(readChecks.some((r) => r > 5), `expected staged batch() read check > 5, got ${JSON.stringify(readChecks)}`);
    const observed = quota.drainObservations();
    assert.ok(observed.some((o) => o.cap === "daily_write"), "staged batch() must observe daily_write cap");
    assert.ok(observed.some((o) => o.cap === "event_read"), "staged batch() must observe event_read cap");
    await session.rollback();
  });

  it("staged exec()/query() accumulate stagedRowsWritten, reset on rollback, and enforce checkBeforeWrite in commitEvent()", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");

    const quota = new ShardQuotaTracker(storage, {
      maxDailyRowsWritten: 4,
      maxDailyRowsRead: 0,
      maxEventRowsRead: 0,
    });

    const writeChecks: number[] = [];
    const origCheckWrite = quota.checkBeforeWrite.bind(quota);
    quota.checkBeforeWrite = (n: number) => {
      writeChecks.push(n);
      return origCheckWrite(n);
    };

    const session = new NativeSqlSession(storage, { directWrites: false, quota });
    await session.begin();
    await session.exec("INSERT INTO items (id, val) VALUES (1, 'a'), (2, 'b')"); // stages 2 rows
    await session.begin();
    await session.query("INSERT INTO items (id, val) VALUES (3, 'c'), (4, 'd') RETURNING id"); // stages +2 (total 4)
    await session.rollback(); // rolls back inner savepoint -> stagedRowsWritten drops back from 4 to 2!
    await session.exec("INSERT INTO items (id, val) VALUES (5, 'e')"); // checkBeforeWrite sees 2 (not 4!), stages +1 (total 3)
    await session.exec("INSERT INTO items (id, val) VALUES (6, 'f'), (7, 'g')"); // checkBeforeWrite sees 3, stages +2 (total 5)
    await session.exec("INSERT INTO items (id, val) VALUES (8, 'h')"); // checkBeforeWrite sees 5 >= 4 -> observes daily_write!
    await session.commit();

    assert.deepEqual(writeChecks, [0, 2, 2, 3, 5]);
    const observedBeforeCommit = quota.drainObservations();
    assert.deepEqual(observedBeforeCommit.map((o) => o.cap), ["daily_write"]);

    // Verify commitEvent() also calls checkBeforeWrite during pendingOps replay (and aborts atomically when enforcement throws).
    const commitChecks: number[] = [];
    quota.checkBeforeWrite = (n: number) => {
      commitChecks.push(n);
      if (n >= 4) throw new Error("SQLite daily write limit reached (4 rows/day); resets at 00:00 UTC");
    };
    assert.throws(() => session.commitEvent(), /daily write limit reached/);
    assert.deepEqual(commitChecks, [0, 2, 3, 5]);
    // Because transactionSync rolled back on the throw, zero rows were committed to SQLite!
    const count = Number((storage.sql.exec("SELECT COUNT(*) AS n FROM items").toArray()[0] as { n: number }).n);
    assert.equal(count, 0);
  });
});

describe("BotShardDO migration retries", () => {
  it("serializes a late commit and its retry, measuring queue wait apart from the turn", async t => {
    const { storage, db } = makeSqliteStorage();
    t.after(() => db.close());
    const shard = new BotShardDO({ storage }, {});
    t.mock.timers.enable({ apis: ["Date"], now: 1000 });
    const logs: string[] = [];
    t.mock.method(console, "log", (line: string) => logs.push(line));
    const exec = () => shard.createExecSession({
      shardId: "busy", nativeSql: true, readOnly: false, maxStorageBytes: 1024 * 1024, directWrites: true,
    });
    const writer = exec(), waiting = exec();
    const signal = new AbortController().signal;
    await writer.onBeforeExecute!(signal, () => {});
    const next = waiting.onBeforeExecute!(signal, () => {});
    let first!: Promise<Response>;
    const bodies: unknown[] = [];
    const client = new CfWorkerdClient({
      retryBaseMs: 0,
      fetcher: { async fetch(input, init) {
        bodies.push(init!.body);
        // The router already forwarded the body. Losing the client response doesn't cancel the DO turn.
        const pending = shard.fetch(new Request(input, { ...init, signal: null }));
        await new Promise<void>(resolve => setImmediate(resolve));
        if (bodies.length === 1) {
          first = pending;
          t.mock.timers.tick(45_000);
          throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
        }
        t.mock.timers.tick(500);
        await writer.onCleanup!();
        await next;
        t.mock.timers.tick(30);
        await waiting.onCleanup!();
        return pending;
      } },
    });
    const step = "insert into counter values (42)";
    db.exec("create table counter (n integer)");
    const replay = await client.shardMigrate("busy", [step]);
    assert.deepEqual(bodies, [JSON.stringify({ sqls: [step] }), JSON.stringify({ sqls: [step] })]);
    const late = await (await first).json();
    assert.equal(late.applied, 1);
    assert.equal(late.queueWaitMs, 45_530);
    assert.equal(replay.applied, 0);
    assert.equal(replay.queueWaitMs, 530);
    assert.equal(db.prepare("select count(*) as n from counter").get()!.n, 1);
    assert.equal(db.prepare("select count(*) as n from _camel_migrations").get()!.n, 1);
    const turns = logs.map(line => JSON.parse(line));
    assert.deepEqual(turns.filter(row => row.ahead > 0), [
      { type: "workerd_shard_turn", operation: "exec", shardId: "busy", ahead: 1, queueWaitMs: 45_500, heldMs: 30 },
      { type: "workerd_shard_turn", operation: "migrate", shardId: "busy", ahead: 2, queueWaitMs: 45_530, heldMs: 0 },
      { type: "workerd_shard_turn", operation: "migrate", shardId: "busy", ahead: 3, queueWaitMs: 530, heldMs: 0 },
    ]);
  });

  it("retries a broken migration request stream before the shard sees it", async () => {
    const router = (await import(new URL("../workerd/src/index.ts", import.meta.url).href)).default;
    let requests = 0, forwarded = 0;
    const env = {
      WORKERD_ALLOW_UNAUTHENTICATED_DEV: "1",
      BOT_SHARD_DO: { getByName: () => ({ async fetch() {
        forwarded++;
        return Response.json({ ok: true, applied: 1 });
      } }) },
    };
    const client = new CfWorkerdClient({
      baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async (input, init) => {
        const request = new Request(input, init);
        if (++requests === 1) request.arrayBuffer = async () => { throw new DOMException("aborted", "AbortError"); };
        return router.fetch(request, env);
      },
    });
    assert.equal((await client.shardMigrate("bot", ["create table t (x int)"])).applied, 1);
    assert.equal(requests, 2);
    assert.equal(forwarded, 1);
  });

  it("does not replay across a preview server reset at either HTTP hop", async t => {
    const router = (await import(new URL("../workerd/src/index.ts", import.meta.url).href)).default;
    t.mock.method(console, "error", () => {});
    let calls = 0;
    const env = {
      WORKERD_ALLOW_UNAUTHENTICATED_DEV: "1",
      BOT_SHARD_DO: { getByName: () => ({ async fetch() {
        calls++;
        throw new Error("network connection lost");
      } }) },
    };
    const client = new CfWorkerdClient({
      baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async (input, init) => router.fetch(new Request(input, init), env),
    });
    await assert.rejects(client.shardMigrate("bot--preview-3--g123", ["create table t (x int)"]),
      error => error instanceof CfWorkerdHttpError && error.status === 503 && JSON.parse(error.body).retryable === false);
    assert.equal(calls, 1);
  });

  it("recognizes preview IDs at the router without a client hint, and stops on caller abort", async t => {
    const router = (await import(new URL("../workerd/src/index.ts", import.meta.url).href)).default;
    t.mock.method(console, "error", () => {});
    for (const id of ["bot--preview-2", "bot--preview-2--g123", "preview:bot:2", "live"]) {
      let attempts = 0;
      const caller = new AbortController();
      let forwarded: AbortSignal | undefined;
      const env = {
        WORKERD_ALLOW_UNAUTHENTICATED_DEV: "1",
        BOT_SHARD_DO: { getByName: () => ({ async fetch(req: Request) {
          attempts++;
          forwarded = req.signal;
          if (id === "live") caller.abort();
          throw Object.assign(new Error("network connection lost"), { retryable: true });
        } }) },
      };
      const response = await router.fetch(new Request("https://do.internal/v1/shards/" + encodeURIComponent(id) + "/migrate", {
        method: "POST", body: '{"sqls":[]}', signal: caller.signal,
      }), env);
      assert.equal(attempts, 1);
      assert.equal(response.status, 503);
      assert.equal((await response.json()).retryable, false);
      assert.equal(forwarded?.aborted, id === "live");
    }
  });

  it("distinguishes an interrupted upload at the shard from malformed JSON and trigger errors", async t => {
    const { storage, db } = makeSqliteStorage();
    t.after(() => db.close());
    const shard = new BotShardDO({ storage }, {});
    const malformed = () => new Request("https://do.internal/v1/shards/bot/migrate", { method: "POST", body: "{" });
    const broken = malformed();
    broken.text = async () => { throw new Error("network connection lost"); };
    assert.equal((await shard.fetch(broken)).status, 503);
    assert.equal((await shard.fetch(malformed())).status, 400);

    db.exec(`create table items(id int);
      create trigger reject before insert on items begin
        select raise(abort, 'Durable Object reset because its code was updated.');
      end;`);
    let calls = 0;
    const client = new CfWorkerdClient({ baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async (input, init) => {
      calls++;
      return shard.fetch(new Request(input, init));
    } });
    await assert.rejects(client.shardMigrate("bot", ["insert into items values (1)"]), error =>
      error instanceof CfWorkerdHttpError && error.status === 400 && error.detail() === "Durable Object reset because its code was updated.");
    assert.equal(calls, 1);
  });

  it("rolls back the pending batch and never retries bad SQL or a changed/removed prefix", async t => {
    const { storage, db } = makeSqliteStorage();
    t.after(() => db.close());
    const shard = new BotShardDO({ storage }, {});
    let calls = 0;
    const client = new CfWorkerdClient({ baseUrl: "https://do.internal", retryBaseMs: 0, fetch: async (input, init) => {
      calls++;
      return shard.fetch(new Request(input, init));
    } });
    const first = "create table counter (n integer)";
    const initial = await client.shardMigrate("bot", [first]);
    assert.equal(initial.queueWaitMs, 0);
    const insert = "insert into counter values (1)";
    for (const steps of [[first, insert, "invalid SQL"], [first + " "], []]) {
      const before = calls;
      await assert.rejects(client.shardMigrate("bot", steps), error => {
        assert.ok(error instanceof CfWorkerdHttpError);
        assert.equal(error.status, steps.length === 3 ? 400 : 409);
        assert.equal(JSON.parse(error.body).queueWaitMs, 0);
        return true;
      });
      assert.equal(calls, before + 1);
      assert.equal(db.prepare("select count(*) as n from counter").get()!.n, 0);
      assert.equal(db.prepare("select count(*) as n from _camel_migrations").get()!.n, 1);
    }
    assert.equal((await client.shardMigrate("bot", [first, insert])).applied, 1);
  });
});

describe("BotShardDO POST /v1/shards/:shardId/sql quota tracking & trusted exemption", () => {
  it("tracks quota and reports capsObserved for untrusted /sql calls while keeping trusted calls exempt", async () => {
    const { storage } = makeSqliteStorage();
    const shard = new BotShardDO(
      { storage },
      {
        WORKERD_DAILY_MAX_ROWS_WRITTEN: "3",
        WORKERD_DAILY_MAX_ROWS_READ: "10",
        WORKERD_EVENT_MAX_ROWS_READ: "4",
      },
    );

    const postSql = (body: Record<string, unknown>) =>
      shard.fetch(
        new Request("https://do.internal/v1/shards/bot-1/sql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    // Trusted setup (admin/migration): exempt from quota tracking.
    const setupRes = await postSql({
      trusted: true,
      statements: [
        "CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)",
        "INSERT INTO items (id, val) VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e')",
        "SELECT * FROM items",
      ],
    });
    assert.equal(setupRes.status, 200);
    const setupBody = (await setupRes.json()) as { ok: boolean; capsObserved?: SqliteCapObservation[] };
    assert.equal(setupBody.ok, true);
    assert.equal(setupBody.capsObserved, undefined, "trusted /sql calls must stay exempt from quota");

    const infoAfterTrusted = (await (
      await shard.fetch(new Request("https://do.internal/v1/shards/bot-1"))
    ).json()) as { quota: { rowsWritten: number; rowsRead: number } };
    assert.equal(infoAfterTrusted.quota.rowsWritten, 0);
    assert.equal(infoAfterTrusted.quota.rowsRead, 0);

    // Untrusted /sql call exceeding both daily_write (3) and event_read (4) caps.
    const untrustedRes = await postSql({
      statements: [
        "INSERT INTO items (id, val) VALUES (6, 'f'), (7, 'g'), (8, 'h')",
        "INSERT INTO items (id, val) VALUES (9, 'i')",
        "SELECT * FROM items",
      ],
    });
    assert.equal(untrustedRes.status, 200);
    const untrustedBody = (await untrustedRes.json()) as { ok: boolean; capsObserved?: SqliteCapObservation[] };
    assert.equal(untrustedBody.ok, true);
    assert.ok(Array.isArray(untrustedBody.capsObserved), "untrusted /sql call must return capsObserved");
    const caps = untrustedBody.capsObserved!.map((c) => c.cap).sort();
    assert.ok(caps.includes("daily_write"), `expected daily_write in ${JSON.stringify(caps)}`);
    assert.ok(caps.includes("event_read"), `expected event_read in ${JSON.stringify(caps)}`);

    const infoAfterUntrusted = (await (
      await shard.fetch(new Request("https://do.internal/v1/shards/bot-1"))
    ).json()) as { quota: { rowsWritten: number; rowsRead: number } };
    assert.ok(infoAfterUntrusted.quota.rowsWritten >= 4);
    assert.ok(infoAfterUntrusted.quota.rowsRead >= 9);

    // Multi-statement BEGIN smuggling over /sql is rejected with 400.
    const smuggleRes = await postSql({
      readOnly: true,
      statements: ["SELECT 1 AS begin; INSERT INTO items (id, val) VALUES (99, 'x')"],
    });
    assert.equal(smuggleRes.status, 400);
    const smuggleBody = (await smuggleRes.json()) as { ok: boolean; error: string };
    assert.match(smuggleBody.error, /Run one statement per call/);
  });
});

describe("BotShardDO migration ordering", () => {
  // Let the request's body and microtasks settle, keeping the turn held across an event-loop tick.
  const pending = Symbol("waiting");
  const poll = (response: Promise<Response>) =>
    Promise.race([response, new Promise<typeof pending>(resolve => setImmediate(() => resolve(pending)))]);

  it("verifies an unchanged schema during a handler but never overtakes a queued migration", async () => {
    const { storage } = makeSqliteStorage();
    const shard = new BotShardDO({ storage }, {});
    const migrate = (sqls: string[]) => shard.fetch(new Request("https://do.internal/v1/shards/bot-1/migrate", {
      method: "POST", body: JSON.stringify({ sqls }),
    }));
    const initial = ["create table items (id integer primary key)"];
    assert.equal((await migrate(initial)).status, 200);
    const handler = shard.createExecSession({
      nativeSql: true, readOnly: false, maxStorageBytes: 1024 * 1024, directWrites: false,
    });
    await handler.onBeforeExecute!(new AbortController().signal, () => {});
    try {
      const verified = await poll(migrate(initial));
      assert.ok(verified instanceof Response, "an already applied migration should not wait for a handler");
      assert.deepEqual(await verified.json(), {
        ok: true, shardId: "bot-1", applied: 0, total: 1, queueWaitMs: 0, databaseSizeBytes: storage.sql.databaseSize,
      });
      const append = migrate([...initial, "alter table items add column label text"]);
      assert.equal(await poll(append), pending);
      const stale = migrate(initial);
      assert.equal(await poll(stale), pending);
      await handler.onCleanup!();
      assert.equal((await append).status, 200);
      assert.equal((await stale).status, 409, "the previous schema is now missing a migration");
    } finally {
      await handler.onCleanup!();
    }
  });

  for (const operation of ["queued wipe", "in-progress wipe", "queued import reset"]) {
    it(`rechecks migration history once the ${operation} completes`, async t => {
      const { storage, db } = makeSqliteStorage();
      t.after(() => db.close());
      const shard = new BotShardDO({ storage }, {});
      const url = "https://do.internal/v1/shards/bot--preview-3--g123";
      const migrate = () => shard.fetch(new Request(url + "/migrate", {
        method: "POST", body: JSON.stringify({ sqls: ["create table items (id integer primary key)"] }),
      }));
      const handler = () => shard.createExecSession({
        nativeSql: true, readOnly: false, maxStorageBytes: 1024 * 1024, directWrites: true,
      });
      assert.equal((await migrate()).status, 200);
      db.exec("insert into items values (42)");

      // Pause deleteAll while the old, matching checksum is still visible.
      let deleting = false, finishWipe!: () => void;
      const gate = new Promise<void>(resolve => { finishWipe = resolve; });
      storage.deleteAll = async () => {
        deleting = true;
        await gate;
        db.exec("drop table items; drop table _camel_migrations");
      };
      const current = handler();
      await current.onBeforeExecute!(new AbortController().signal, () => {});
      const reset = operation === "queued import reset"
        ? shard.fetch(new Request(url + "/import", {
            method: "POST", body: JSON.stringify({ mode: "reset", schema: { tables: [] } }),
          }))
        : shard.fetch(new Request(url, { method: "DELETE" }));
      const duringWipe = operation === "in-progress wipe";
      if (duringWipe) await current.onCleanup!();
      assert.equal(await poll(reset), pending);
      assert.equal(deleting, duringWipe);
      const check = migrate();
      assert.equal(await poll(check), pending);
      if (!duringWipe) await current.onCleanup!();
      finishWipe();
      assert.equal((await reset).status, 200);
      const response = await check;
      assert.equal(response.status, 200);
      assert.equal((await response.json()).applied, 1);
      assert.equal(db.prepare("select count(*) as n from items").get()!.n, 0);
      assert.equal(db.prepare("select count(*) as n from _camel_migrations").get()!.n, 1);

      const next = handler();
      await next.onBeforeExecute!(new AbortController().signal, () => {});
      try {
        const verified = await poll(migrate());
        assert.ok(verified instanceof Response, "unchanged checks should resume once admin work finishes");
        assert.equal((await verified.json()).applied, 0);
      } finally {
        await next.onCleanup!();
      }
    });
  }
});

describe("BotShardDO failed handler delivery recording (staged vs directWrites)", () => {
  const failedPreludeResult = (): Record<string, unknown> => ({
    output: [JSON.stringify({ ok: false, error: "handler boom" })],
    truncated: false,
    returned: { index: 0, json: true, truncated: false },
    cpuMs: 1,
  });

  it("staged failed write rolls back writes and leaves deliveryRecorded unset", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const shard = new BotShardDO({ storage }, {});
    const ac = new AbortController();

    const sess = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-staged-fail",
      directWrites: false,
    });

    assert.equal(await sess.onBeforeExecute!(ac.signal, () => {}), undefined);
    await sess.interceptTool!("sql_exec", { sql: "INSERT INTO items (id, val) VALUES (1, 'staged')" });
    const result = failedPreludeResult();
    await sess.onAfterExecute!({ ok: true, result });
    await sess.onCleanup!();

    assert.equal(result.deliveryRecorded, undefined);
    assert.deepEqual(storage.sql.exec("SELECT id FROM items").toArray(), []);
    const hasDeliveries =
      storage.sql
        .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_deliveries'")
        .toArray().length > 0;
    assert.equal(hasDeliveries, false, "staged failure must not create/write _camel_deliveries");

    // Re-running with the same delivery key does not short-circuit because no receipt was recorded.
    const retry = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-staged-fail",
      directWrites: false,
    });
    assert.equal(await retry.onBeforeExecute!(ac.signal, () => {}), undefined);
    await retry.onCleanup!();
  });

  it("directWrites committed write + handler throw records delivery under the lock so queued duplicates short-circuit", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const shard = new BotShardDO({ storage }, {});
    const ac = new AbortController();

    const first = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-direct-fail",
      directWrites: true,
    });
    const duplicate = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-direct-fail",
      directWrites: true,
    });

    assert.equal(await first.onBeforeExecute!(ac.signal, () => {}), undefined);
    // 1. Direct write commits immediately to DO SQLite.
    await first.interceptTool!("sql_exec", { sql: "INSERT INTO items (id, val) VALUES (1, 'committed')" });
    // 2. Also open a transaction and stage a second write to verify abortAll() still rolls back staged ops.
    await first.interceptTool!("sql_begin", {});
    await first.interceptTool!("sql_exec", { sql: "INSERT INTO items (id, val) VALUES (2, 'uncommitted')" });

    // 3. Queue a duplicate delivery while the first event still holds the DO turn lock.
    let dupQueued = false;
    const dupPromise = Promise.resolve(
      duplicate.onBeforeExecute!(ac.signal, () => {
        dupQueued = true;
      }),
    );
    await Promise.resolve();
    assert.equal(dupQueued, true, "duplicate must wait behind the active DO turn lock");

    // 4. First handler fails (prelude returns ok:false): staged write rolled back, delivery recorded in lock!
    const result = failedPreludeResult();
    await first.onAfterExecute!({ ok: true, result });
    assert.equal(result.deliveryRecorded, true);
    await first.onCleanup!();

    // 5. Queued duplicate acquires the lock and MUST immediately short-circuit as alreadyDelivered!
    const dupShortCircuit = await dupPromise;
    await duplicate.onCleanup!();
    assert.equal(dupShortCircuit?.alreadyDelivered, true);
    assert.equal(dupShortCircuit?.deliveryRecorded, true);

    // Row 1 survived (committed direct write), row 2 rolled back, delivery recorded in _camel_deliveries.
    assert.deepEqual(
      storage.sql.exec("SELECT id, val FROM items ORDER BY id").toArray().map((r) => ({ ...r })),
      [{ id: 1, val: "committed" }],
    );
    assert.deepEqual(
      storage.sql.exec("SELECT id FROM _camel_deliveries WHERE id = 'del-direct-fail'").toArray().map((r) => ({ ...r })),
      [{ id: "del-direct-fail" }],
    );
  });

  it("directWrites runtime abort (outcome.ok=false) after committed write still records delivery under lock, while no-write or rolled-back batch failure does not", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const shard = new BotShardDO({ storage }, {});
    const ac = new AbortController();

    // Case A: Failed directWrites event with NO committed write (read + rolled-back batch error).
    const noWrite = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-direct-nowrite",
      directWrites: true,
    });
    assert.equal(await noWrite.onBeforeExecute!(ac.signal, () => {}), undefined);
    await noWrite.interceptTool!("sql_query", { sql: "SELECT * FROM items" });
    await assert.rejects(
      () =>
        noWrite.interceptTool!("sql_batch", {
          statements: [
            { sql: "INSERT INTO items (id, val) VALUES (10, 'rolled-back')" },
            { sql: "INSERT INTO items (id, val) VALUES (10, 'pk-conflict')" },
          ],
        })!,
    );
    const noWriteResult = failedPreludeResult();
    await noWrite.onAfterExecute!({ ok: true, result: noWriteResult });
    await noWrite.onCleanup!();
    assert.equal(noWriteResult.deliveryRecorded, undefined, "rolled-back batch must not mark deliveryRecorded");
    assert.deepEqual(storage.sql.exec("SELECT id FROM items").toArray(), []);

    // Case B: Committed direct write followed by runtime abort (outcome.ok === false, e.g. timeout/disconnect).
    const aborted = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-direct-abort",
      directWrites: true,
    });
    assert.equal(await aborted.onBeforeExecute!(ac.signal, () => {}), undefined);
    await aborted.interceptTool!("sql_exec", { sql: "INSERT INTO items (id, val) VALUES (20, 'persisted')" });
    await aborted.onAfterExecute!({ ok: false, error: new Error("Execution timed out") });
    await aborted.onCleanup!();

    const replay = shard.createExecSession({
      nativeSql: true,
      readOnly: false,
      maxStorageBytes: 1024 * 1024,
      delivery: "del-direct-abort",
      directWrites: true,
    });
    const shortCircuit = await replay.onBeforeExecute!(ac.signal, () => {});
    await replay.onCleanup!();
    assert.equal(shortCircuit?.alreadyDelivered, true);
    assert.deepEqual(
      storage.sql.exec("SELECT id FROM _camel_deliveries WHERE id = 'del-direct-abort'").toArray().map((r) => ({ ...r })),
      [{ id: "del-direct-abort" }],
    );
  });
});

describe("BotShardDO compact delivery receipts (WORKERD_COMPACT_DELIVERIES)", () => {
  const DAY = 24 * 3600_000;
  const shape = (storage: FakeDoStorage) => ({
    sql: String(
      storage.sql.exec("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = '_camel_deliveries'").toArray()[0]
        ?.sql ?? "",
    ),
    indexes: storage.sql
      .exec("SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = '_camel_deliveries' AND sql IS NOT NULL")
      .toArray()
      .map((r) => String(r.name)),
  });
  const ids = (storage: FakeDoStorage) =>
    storage.sql.exec("SELECT id FROM _camel_deliveries ORDER BY id").toArray().map((r) => String(r.id));

  it("creates the WITHOUT ROWID table with no at index, and a receipt costs one row", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const sess = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await sess.exec("INSERT INTO items (id, val) VALUES (1, 'a')");
    assert.deepEqual(sess.commitEvent({ delivery: "d1" }), { wrote: true, deliveryRecorded: true });
    const s = shape(storage);
    assert.match(s.sql, /without rowid/i);
    assert.deepEqual(s.indexes, []);
    assert.deepEqual(ids(storage), ["d1"]);

    // With the table ready, the receipt itself is the only delivery row written (the fake counts table rows).
    const again = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await again.exec("INSERT INTO items (id, val) VALUES (2, 'b')");
    again.commitEvent({ delivery: "d2", deliveriesReady: true, pruneDeliveries: false });
    assert.equal(again.stats().deliveryRowsWritten, 1);
    assert.deepEqual(ids(storage), ["d1", "d2"]);
  });

  it("converts an existing rowid table: unexpired receipts kept, expired ones and the at index dropped", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    storage.sql.exec("CREATE TABLE _camel_deliveries (id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL)");
    storage.sql.exec("CREATE INDEX _camel_deliveries_at ON _camel_deliveries (at)");
    storage.sql.exec("INSERT INTO _camel_deliveries (id, at) VALUES ('old', ?), ('recent', ?)", Date.now() - 3 * DAY, Date.now() - 60_000);

    const sess = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await sess.exec("INSERT INTO items (id, val) VALUES (1, 'a')");
    sess.commitEvent({ delivery: "new" });

    const s = shape(storage);
    assert.match(s.sql, /without rowid/i);
    assert.deepEqual(s.indexes, []);
    assert.deepEqual(ids(storage), ["new", "recent"]);
    assert.equal(
      storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name = '_camel_deliveries_compact'").toArray().length,
      0,
      "the staging table takes the old name",
    );

    // A second conversion pass is a no-op; an index a pre-compact writer added back is dropped.
    storage.sql.exec("CREATE INDEX _camel_deliveries_at ON _camel_deliveries (at)");
    const next = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await next.exec("INSERT INTO items (id, val) VALUES (2, 'b')");
    next.commitEvent({ delivery: "newer" });
    assert.deepEqual(shape(storage).indexes, []);
    assert.deepEqual(ids(storage), ["new", "newer", "recent"]);
  });

  it("prunes expired receipts from the compact table and keeps the legacy shape when the flag is off", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const first = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await first.exec("INSERT INTO items (id, val) VALUES (1, 'a')");
    first.commitEvent({ delivery: "fresh" });
    storage.sql.exec("INSERT INTO _camel_deliveries (id, at) VALUES ('stale', ?)", Date.now() - 3 * DAY);
    const second = new NativeSqlSession(storage, { directWrites: true, compactDeliveries: true });
    await second.exec("INSERT INTO items (id, val) VALUES (2, 'b')");
    second.commitEvent({ delivery: "fresher", deliveriesReady: true, pruneDeliveries: true });
    assert.deepEqual(ids(storage), ["fresh", "fresher"]);

    const legacy = makeSqliteStorage().storage;
    legacy.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    const off = new NativeSqlSession(legacy, { directWrites: true });
    await off.exec("INSERT INTO items (id, val) VALUES (1, 'a')");
    off.commitEvent({ delivery: "d" });
    const s = shape(legacy);
    assert.doesNotMatch(s.sql, /without rowid/i);
    assert.deepEqual(s.indexes, ["_camel_deliveries_at"]);
    legacy.sql.exec("INSERT INTO _camel_deliveries (id, at) VALUES ('stale', ?)", Date.now() - 3 * DAY);
    const off2 = new NativeSqlSession(legacy, { directWrites: true });
    await off2.exec("INSERT INTO items (id, val) VALUES (2, 'b')");
    off2.commitEvent({ delivery: "d2", deliveriesReady: true, pruneDeliveries: true });
    assert.deepEqual(ids(legacy), ["d", "d2"], "the shape-agnostic prune also works on the rowid table");
  });

  it("a duplicate delivery still short-circuits under the DO turn lock with compact receipts", async () => {
    const { storage } = makeSqliteStorage();
    storage.sql.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT)");
    storage.sql.exec("CREATE TABLE _camel_deliveries (id TEXT PRIMARY KEY NOT NULL, at INTEGER NOT NULL)");
    storage.sql.exec("INSERT INTO _camel_deliveries (id, at) VALUES ('before-conversion', ?)", Date.now());
    const shard = new BotShardDO({ storage }, { WORKERD_COMPACT_DELIVERIES: "1" });
    const ac = new AbortController();
    const open = (delivery: string) =>
      shard.createExecSession({ nativeSql: true, readOnly: false, maxStorageBytes: 1024 * 1024, delivery, directWrites: true });

    const first = open("del-compact");
    assert.equal(await first.onBeforeExecute!(ac.signal, () => {}), undefined);
    await first.interceptTool!("sql_exec", { sql: "INSERT INTO items (id, val) VALUES (1, 'committed')" });
    const result: Record<string, unknown> = {
      output: [JSON.stringify({ ok: false, error: "handler boom" })],
      truncated: false,
      returned: { index: 0, json: true, truncated: false },
      cpuMs: 1,
    };
    await first.onAfterExecute!({ ok: true, result });
    assert.equal(result.deliveryRecorded, true);
    await first.onCleanup!();
    assert.match(shape(storage).sql, /without rowid/i);

    for (const delivery of ["del-compact", "before-conversion"]) {
      const dup = open(delivery);
      const shortCircuit = await dup.onBeforeExecute!(ac.signal, () => {});
      await dup.onCleanup!();
      assert.equal(shortCircuit?.alreadyDelivered, true, `${delivery} must be seen as delivered`);
    }
  });
});
