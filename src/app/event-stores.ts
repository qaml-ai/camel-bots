import type { BotHost, BotManifest, BotVersion } from "../types.ts";
import type { BotDatabaseLike, BotStoreLike } from "../storage/workerd-store.ts";

export class MigrationError extends Error { version?: BotVersion; }

/** Each database commits independently. The dispatcher holds the bot's turn until both finish. */
export class EventStores {
  private shared?: Promise<BotDatabaseLike>;
  private readonly store: BotStoreLike;
  private readonly base: string;
  private readonly manifest: BotManifest;
  private readonly guild: string | null;
  private readonly readOnly: boolean;
  constructor(store: BotStoreLike, base: string, manifest: BotManifest, guild: string | null, readOnly: boolean) {
    this.store = store; this.base = base; this.manifest = manifest; this.guild = guild; this.readOnly = readOnly;
  }

  get id() { return this.manifest.storage === "server" && this.guild ? `${this.base}--g${this.guild}` : this.base; }

  private async migrate(database: BotDatabaseLike, shared: boolean) {
    const migrations = shared && this.manifest.storage === "server" ? this.manifest.sharedMigrations : this.manifest.migrations;
    if (migrations === undefined && this.manifest.storage !== "server") return;
    try { await database.migrate(migrations ?? []); }
    catch (error) { throw new MigrationError(`Database migration failed (${shared ? "shared" : this.guild ?? "bot"}): ${(error as Error).message}`); }
  }

  open() { return this.store.open(this.id); }

  async prepare(database: BotDatabaseLike) {
    await this.migrate(database, this.id === this.base);
    // A pending shared schema must fail before any handler side effect, even if this event never reads it.
    if (this.id !== this.base) {
      await this.migrate(await this.store.open(this.base), true);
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
