import type { BotHost, BotManifest, BotVersion, EventOutcome } from "../types.ts";
import type { BotDatabaseLike, BotStoreLike } from "../storage/workerd-store.ts";
import { MigrationUnavailable } from "../storage/errors.ts";

export class MigrationError extends Error {
  version?: BotVersion;
  readonly reason: "host" | "code";
  readonly wallMs: number;

  constructor(scope: string, cause: unknown, started: number) {
    // Release checks and repair use this prefix to tell which database we reached (RAN_PAST).
    super(`Database migration failed (${scope}): ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.reason = cause instanceof MigrationUnavailable ? "host" : "code";
    this.wallMs = Math.max(0, Date.now() - started);
  }

  outcome(): EventOutcome {
    return { ok: false, reason: this.reason, error: this.message, wallMs: this.wallMs, logs: [] };
  }
}

/** Each database commits independently. The dispatcher holds the bot's turn until both finish. */
export class EventStores {
  private shared?: Promise<BotDatabaseLike>;
  private readonly store: BotStoreLike;
  private readonly base: string;
  private readonly manifest: BotManifest;
  private readonly guild: string | null;
  private readonly readOnly: boolean;
  private readonly signal?: AbortSignal;
  constructor(store: BotStoreLike, base: string, manifest: BotManifest, guild: string | null, readOnly: boolean, signal?: AbortSignal) {
    this.signal = signal;
    this.store = store; this.base = base; this.manifest = manifest; this.guild = guild; this.readOnly = readOnly;
  }

  get id() { return this.manifest.storage === "server" && this.guild ? `${this.base}--g${this.guild}` : this.base; }

  private async migrate(database: BotDatabaseLike, shared: boolean, started = Date.now()) {
    const migrations = shared && this.manifest.storage === "server" ? this.manifest.sharedMigrations : this.manifest.migrations;
    if (migrations === undefined && this.manifest.storage !== "server") return;
    try { await database.migrate(migrations ?? [], this.signal); }
    catch (error) { throw new MigrationError(shared ? "shared" : this.guild ?? "bot", error, started); }
  }

  open() { return this.store.open(this.id); }

  async prepare(database: BotDatabaseLike) {
    const started = Date.now();
    await this.migrate(database, this.id === this.base, started);
    // A pending shared schema must fail before any handler side effect, even if this event never reads it.
    if (this.id !== this.base) {
      await this.migrate(await this.store.open(this.base), true, started);
    }
  }

  sharedSql(database: BotDatabaseLike): BotHost["sql"] {
    if (this.id === this.base) return database.sql;
    const get = () => this.shared ??= (async () => {
      const shared = await this.store.open(this.base);
      await this.migrate(shared, true);
      await shared.beginEvent("barrier", { readOnly: this.readOnly });
      return shared;
    })();
    return {
      exec: async (...args) => (await get()).sql.exec(...args),
      query: async (...args) => (await get()).sql.query(...args),
      batch: async (...args) => {
        const shared = await get();
        if (shared.sql.batch) return shared.sql.batch(...args);
        throw new Error("Shared storage does not support sql.batch");
      },
      begin: async () => (await get()).sql.begin(),
      commit: async (...args) => (await get()).sql.commit(...args),
      rollback: async (...args) => (await get()).sql.rollback(...args),
    };
  }

  async finish(ok: boolean): Promise<boolean> {
    if (!this.shared) return false;
    const shared = await this.shared;
    if (!ok || this.readOnly) { shared.abortEvent(); return false; }
    return !!(await shared.commitEvent()).wrote;
  }

  async abort() { (await this.shared?.catch(() => undefined))?.abortEvent(); }
}
