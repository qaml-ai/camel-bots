import type { BotHost, BotManifest } from "../types.ts";
import type { BotStore } from "../storage/store.ts";
import type { BotDatabase } from "../storage/bot-database.ts";

export class MigrationError extends Error {}

/** Each database commits independently. The dispatcher holds the bot's turn until both finish. */
export class EventStores {
  private shared?: Promise<BotDatabase>;
  private readonly store: BotStore;
  private readonly base: string;
  private readonly manifest: BotManifest;
  private readonly guild: string | null;
  private readonly readOnly: boolean;
  constructor(store: BotStore, base: string, manifest: BotManifest, guild: string | null, readOnly: boolean) {
    this.store = store; this.base = base; this.manifest = manifest; this.guild = guild; this.readOnly = readOnly;
  }

  get id() { return this.manifest.storage === "server" && this.guild ? `${this.base}--g${this.guild}` : this.base; }

  private async migrate(database: BotDatabase, shared: boolean) {
    const migrations = shared && this.manifest.storage === "server" ? this.manifest.sharedMigrations : this.manifest.migrations;
    if (migrations === undefined && this.manifest.storage !== "server") return;
    try { await database.migrate(migrations ?? []); }
    catch (error) { throw new MigrationError(`Database migration failed (${shared ? "shared" : this.guild ?? "bot"}): ${(error as Error).message}`); }
  }

  async open() {
    const database = await this.store.open(this.id);
    await this.migrate(database, this.id === this.base);
    // A pending shared schema must fail before any handler side effect, even if this event never reads it.
    if (this.id !== this.base && this.manifest.sharedMigrations !== undefined) {
      await this.migrate(await this.store.open(this.base), true);
    }
    return database;
  }

  sharedSql(database: BotDatabase): BotHost["sql"] {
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
