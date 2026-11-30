import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    commitEvent(options?: { delivery?: string }): { wrote: boolean; deliveryRecorded: boolean };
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
