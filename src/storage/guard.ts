import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync, type StatementSync } from "node:sqlite";

/** The guard extension (native/sqlite-guard), without its suffix: SQLite adds .so or .dylib. */
const LIBRARY = fileURLToPath(new URL("../../native/sqlite-guard/build/guard", import.meta.url));

/**
 * A connection to a bot's database with the guard extension loaded, and the handle to steer it. Node 22's node:sqlite
 * has no progress handler, authorizer or defensive switch, so the extension sets them (see guard.c). Loading further
 * extensions is switched off once it is in. The guard's token stays in this process, so a bot's SQL cannot steer it.
 */
export class GuardedConnection {
  readonly db: DatabaseSync;
  private readonly token = randomBytes(24).toString("hex");
  private readonly steer: StatementSync;

  constructor(path: string) {
    if (!existsSync(`${LIBRARY}.so`) && !existsSync(`${LIBRARY}.dylib`)) throw new Error("The SQLite guard extension is not built: run npm run build:native");
    this.db = new DatabaseSync(path, { allowExtension: true, enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
    try {
      this.db.loadExtension(LIBRARY);
      this.db.enableLoadExtension(false);
      this.steer = this.db.prepare("select guard(?, ?, ?)");
      this.steer.get(this.token, "init", 0);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Interrupt statements that run past `ms` from now (0: no deadline). */
  deadline(ms: number) { this.steer.get(this.token, "deadline", ms); }

  /** Run the host's own SQL, which the authorizer lets through (transaction control, PRAGMAs, replay). */
  trusted<T>(work: (db: DatabaseSync) => T): T {
    this.steer.get(this.token, "trust", 1);
    try { return work(this.db); }
    finally { this.steer.get(this.token, "trust", 0); }
  }

  /** Split with SQLite's own parser rules, so trigger bodies and quoted semicolons stay intact. */
  *statements(sql: string): Generator<string> {
    while (sql.length) {
      const row = this.steer.get(this.token, "statement", sql);
      const statement = Object.values(row!)[0] as string;
      if (!statement) break;
      yield statement;
      sql = sql.slice(statement.length);
    }
  }

  /** Schema SQL must not cause unrecorded data changes while a migration is replayed. */
  migrationSchema<T>(work: () => T): T {
    this.steer.get(this.token, "migration_schema", 1);
    try { return work(); } finally { this.steer.get(this.token, "migration_schema", 0); }
  }

  /** Switch triggers off while changesets replay: their effects are already in them. */
  triggers(on: boolean) { this.steer.get(this.token, "triggers", on ? 1 : 0); }

  close() { if (this.db.isOpen) this.db.close(); }
}
