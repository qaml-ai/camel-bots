/** The slice of DurableObjectStorage the tracker uses (structural, so Node tests can fake it). */
export interface QuotaStorage {
  sql: { readonly databaseSize?: number; exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] } };
  transactionSync<T>(fn: () => T): T;
}

const QUOTA_TABLE_SQL =
  "create table if not exists _camel_quota (day text primary key not null, rows_written integer not null, rows_read integer not null)";

/** A request without an explicit rollout decision only observes tier limits. */
export const SQLITE_CAP_ENFORCEMENT = false;
export const WARNING_THRESHOLD_RATIO = 0.8;
export const DEFAULT_MAX_STORAGE_BYTES = 400 * 1024 * 1024;

export type SqliteCapName = "daily_write" | "daily_read" | "event_read" | "storage_bytes";
export interface SqliteCapObservation {
  cap: SqliteCapName;
  limit: number;
  value: number;
  day: string;
  enforced?: boolean;
}

export interface QuotaCheckOptions {
  maxDailyRowsWritten?: number;
  maxDailyRowsRead?: number;
  maxEventRowsRead?: number;
  maxStorageBytes?: number;
  enforceCaps?: boolean;
  /** Whether the storage cap blocks, when it differs from enforceCaps (the plan storage cap is observed only for now). */
  enforceStorage?: boolean;
  capacityLabel?: string;
  /** Read-only events can overlap. Each execution takes its own observations back to the host. */
  observations?: { limits: SqliteCapObservation[]; warnings: SqliteCapObservation[] };
}

export function capacityErrorMessage(cap: SqliteCapName, capacityLabel?: string): string {
  const tierNote = capacityLabel ? ` (${capacityLabel})` : "";
  switch (cap) {
    case "daily_write":
    case "daily_read":
      return `This bot reached its daily database activity capacity${tierNote}. It resets at midnight UTC, or the owner can upgrade for higher capacity.`;
    case "event_read":
      return `This action exceeded the bot's per-event database activity capacity${tierNote}. Ask camel-builder to lighten what this command checks, or upgrade for higher capacity.`;
    case "storage_bytes":
      return `This bot reached its database storage capacity${tierNote}. Ask camel-builder to clear old records, or upgrade for higher capacity.`;
  }
}

/** A write can finish exactly at the platform ceiling. The next write needs room to start. */
export function checkStorageCeiling(bytes: number, ceiling: number, afterWrite: boolean, options?: QuotaCheckOptions): void {
  if (afterWrite ? bytes <= ceiling : bytes < ceiling) return;
  throw new Error(options?.enforceCaps ? capacityErrorMessage("storage_bytes", options.capacityLabel) : `The database is full (${ceiling} bytes at most)`);
}

function effectiveLimit(override: number | undefined, fallback: number): number {
  return override !== undefined && override > 0 ? override : fallback;
}

export interface ShardQuotaSnapshot {
  day: string;
  rowsWritten: number;
  maxRowsWritten: number;
  rowsRead: number;
  maxRowsRead: number;
  maxEventRowsRead: number;
}

export function parsePositiveInt(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function utcDayString(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Per-shard daily SQLite rowsWritten/rowsRead quota tracker with lazy persistence.
 * Zero overhead when all caps are 0/unset; when enabled, loads once per DO cold start and flushes
 * every 1,000 writes or 500,000 reads, and when a daily cap is reached.
 */
export class ShardQuotaTracker {
  private readonly storage: QuotaStorage;
  readonly maxDailyRowsWritten: number;
  readonly maxDailyRowsRead: number;
  readonly maxEventRowsRead: number;
  private loaded = false;
  private tableReady = false;
  private dayPruned = "";
  private day = "";
  private rowsWritten = 0;
  private rowsRead = 0;
  private dirtyWrites = 0;
  private dirtyReads = 0;
  private readonly observedCaps = new Set<string>();
  private readonly pendingObservations: SqliteCapObservation[] = [];
  private readonly observedWarnings = new Set<string>();
  private readonly pendingWarnings: SqliteCapObservation[] = [];

  constructor(
    storage: QuotaStorage,
    limits: { maxDailyRowsWritten: number; maxDailyRowsRead: number; maxEventRowsRead: number },
  ) {
    this.storage = storage;
    this.maxDailyRowsWritten = limits.maxDailyRowsWritten;
    this.maxDailyRowsRead = limits.maxDailyRowsRead;
    this.maxEventRowsRead = limits.maxEventRowsRead;
  }

  get enabled(): boolean {
    return this.enabledFor();
  }

  enabledFor(override?: QuotaCheckOptions): boolean {
    return effectiveLimit(override?.maxDailyRowsWritten, this.maxDailyRowsWritten) > 0
      || effectiveLimit(override?.maxDailyRowsRead, this.maxDailyRowsRead) > 0
      || effectiveLimit(override?.maxEventRowsRead, this.maxEventRowsRead) > 0
      || (override?.maxStorageBytes ?? 0) > 0;
  }

  resetCache(): void {
    this.observedCaps.clear();
    this.observedWarnings.clear();
    this.pendingObservations.length = 0;
    this.pendingWarnings.length = 0;
    this.loaded = false;
    this.tableReady = false;
    this.dayPruned = "";
    this.day = "";
    this.rowsWritten = 0;
    this.rowsRead = 0;
    this.dirtyWrites = 0;
    this.dirtyReads = 0;
  }

  private ensureCurrentDay(needsDaily = false): void {
    const today = utcDayString();
    if (!this.loaded && (needsDaily || this.maxDailyRowsWritten > 0 || this.maxDailyRowsRead > 0)) {
      this.loaded = true;
      this.day = today;
      try {
        const exists = this.storage.sql
          .exec("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = '_camel_quota' LIMIT 1")
          .toArray();
        if (exists.length > 0) {
          const row = this.storage.sql
            .exec("SELECT rows_written, rows_read FROM _camel_quota WHERE day = ? LIMIT 1", today)
            .toArray()[0] as { rows_written?: number; rows_read?: number } | undefined;
          if (row) {
            this.rowsWritten = Number(row.rows_written ?? 0);
            this.rowsRead = Number(row.rows_read ?? 0);
          }
        }
      } catch {
        // Best-effort load; never block execution on quota metadata read failure.
      }
      return;
    }
    if (this.day !== today) {
      this.day = today;
      this.rowsWritten = 0;
      this.rowsRead = 0;
      this.dirtyWrites = 0;
      this.dirtyReads = 0;
    }
  }

  private observeOnce(cap: SqliteCapName, limit: number, value: number, warning: boolean, enforced: boolean, pending: SqliteCapObservation[]): void {
    const seen = warning ? this.observedWarnings : this.observedCaps;
    const day = utcDayString();
    const key = `${day}:${cap}`;
    if (seen.has(key)) return;
    for (const old of seen) if (!old.startsWith(day)) seen.delete(old);
    seen.add(key);
    const observation = { cap, limit, value, day, ...(enforced ? { enforced: true } : {}) };
    pending.push(observation);
    console.log(JSON.stringify({ type: warning ? "sqlite_cap_warning" : "sqlite_cap_observed", ...observation }));
  }

  private observeWarning(cap: SqliteCapName, limit: number, value: number, override?: QuotaCheckOptions): void {
    this.observeOnce(cap, limit, value, true, false, override?.observations?.warnings ?? this.pendingWarnings);
  }

  private observeCap(cap: SqliteCapName, limit: number, value: number, enforced = false, override?: QuotaCheckOptions): void {
    this.observeOnce(cap, limit, value, false, enforced, override?.observations?.limits ?? this.pendingObservations);
  }

  drainObservations(override?: QuotaCheckOptions): SqliteCapObservation[] {
    return (override?.observations?.limits ?? this.pendingObservations).splice(0);
  }

  drainWarnings(override?: QuotaCheckOptions): SqliteCapObservation[] {
    return (override?.observations?.warnings ?? this.pendingWarnings).splice(0);
  }

  /**
   * `over` records the crossing (observed in every mode). `refuse` (default: `over`) is when an enforced cap throws.
   * The daily caps refuse less than they observe: see checkBeforeWrite.
   */
  private check(cap: SqliteCapName, limit: number, value: number, over: boolean, override?: QuotaCheckOptions, refuse = over): void {
    if (over) {
      const enforce = override?.enforceCaps ?? SQLITE_CAP_ENFORCEMENT;
      this.observeCap(cap, limit, value, enforce, override);
      if (enforce && refuse) throw new Error(capacityErrorMessage(cap, override?.capacityLabel));
    } else if (value >= limit * WARNING_THRESHOLD_RATIO) {
      this.observeWarning(cap, limit, value, override);
    }
  }

  /** Crossing the daily total is allowed within an event. Check both prior totals even for a zero-read INSERT. */
  checkBeforeWrite(eventRowsWritten: number, override?: QuotaCheckOptions): void {
    const read = effectiveLimit(override?.maxDailyRowsRead, this.maxDailyRowsRead);
    if (read > 0 && override?.enforceCaps) {
      this.ensureCurrentDay(true);
      if (this.rowsRead >= read) this.check("daily_read", read, this.rowsRead, true, override);
    }
    const limit = effectiveLimit(override?.maxDailyRowsWritten, this.maxDailyRowsWritten);
    if (limit <= 0) return;
    this.ensureCurrentDay(true);
    const value = this.rowsWritten + eventRowsWritten;
    this.check("daily_write", limit, value, value >= limit, override, this.rowsWritten >= limit || eventRowsWritten >= limit);
  }

  /** Inside the committing transaction, reject a single event exceeding the entire write allowance. */
  checkAfterWrite(eventRowsWritten: number, override?: QuotaCheckOptions): void {
    const limit = effectiveLimit(override?.maxDailyRowsWritten, this.maxDailyRowsWritten);
    if (limit > 0 && eventRowsWritten > limit) this.check("daily_write", limit, this.rowsWritten + eventRowsWritten, true, override);
  }

  /** As checkBeforeWrite for the daily read cap. The per-event cap stops the event that crosses it. */
  checkAfterRead(eventRowsRead: number, override?: QuotaCheckOptions): void {
    const perEvent = effectiveLimit(override?.maxEventRowsRead, this.maxEventRowsRead);
    if (perEvent > 0) this.check("event_read", perEvent, eventRowsRead, eventRowsRead > perEvent, override);
    const daily = effectiveLimit(override?.maxDailyRowsRead, this.maxDailyRowsRead);
    if (daily <= 0) return;
    this.ensureCurrentDay(true);
    const value = this.rowsRead + eventRowsRead;
    this.check("daily_read", daily, value, value > daily, override, this.rowsRead >= daily || eventRowsRead > daily);
  }

  checkStorageBytes(currentBytes: number, maxStorageBytes: number, override?: QuotaCheckOptions): void {
    if (maxStorageBytes <= 0) return;
    const options = override?.enforceStorage === undefined ? override : { ...override, enforceCaps: override.enforceStorage };
    this.check("storage_bytes", maxStorageBytes, currentBytes, currentBytes >= maxStorageBytes, options);
  }

  recordEvent(eventRowsWritten: number, eventRowsRead: number, override?: QuotaCheckOptions): void {
    const write = effectiveLimit(override?.maxDailyRowsWritten, this.maxDailyRowsWritten);
    const read = effectiveLimit(override?.maxDailyRowsRead, this.maxDailyRowsRead);
    if (write <= 0 && read <= 0) return;
    if (eventRowsWritten <= 0 && eventRowsRead <= 0) return;
    this.ensureCurrentDay(true);
    this.rowsWritten += eventRowsWritten;
    this.rowsRead += eventRowsRead;
    this.dirtyWrites += eventRowsWritten;
    this.dirtyReads += eventRowsRead;
    const enforce = override?.enforceCaps ?? SQLITE_CAP_ENFORCEMENT;
    if (write > 0 && eventRowsWritten > 0) {
      if (this.rowsWritten >= write) this.observeCap("daily_write", write, this.rowsWritten, enforce, override);
      else if (this.rowsWritten >= write * WARNING_THRESHOLD_RATIO) this.observeWarning("daily_write", write, this.rowsWritten, override);
    }
    if (read > 0 && eventRowsRead > 0) {
      if (this.rowsRead >= read) this.observeCap("daily_read", read, this.rowsRead, enforce, override);
      else if (this.rowsRead >= read * WARNING_THRESHOLD_RATIO) this.observeWarning("daily_read", read, this.rowsRead, override);
    }
    if (this.dirtyWrites >= 1_000 || this.dirtyReads >= 500_000
      || (write > 0 && this.rowsWritten >= write) || (read > 0 && this.rowsRead >= read)) {
      this.flush();
    }
  }

  private flush(): void {
    try {
      this.storage.transactionSync(() => {
        if (!this.tableReady) {
          this.storage.sql.exec(QUOTA_TABLE_SQL).toArray();
        }
        this.storage.sql
          .exec(
            "insert into _camel_quota (day, rows_written, rows_read) values (?, ?, ?) on conflict (day) do update set rows_written = excluded.rows_written, rows_read = excluded.rows_read",
            this.day,
            this.rowsWritten,
            this.rowsRead,
          )
          .toArray();
        if (this.dayPruned !== this.day) {
          this.storage.sql.exec("delete from _camel_quota where day < ?", this.day).toArray();
        }
        const bytes = this.storage.sql.databaseSize;
        if (bytes !== undefined) checkStorageCeiling(bytes, DEFAULT_MAX_STORAGE_BYTES, true);
      });
      this.tableReady = true;
      this.dayPruned = this.day;
      this.dirtyWrites = 0;
      this.dirtyReads = 0;
    } catch {
      // Never fail an event because of quota persistence.
    }
  }

  snapshot(): ShardQuotaSnapshot {
    this.ensureCurrentDay();
    return {
      day: this.day || utcDayString(),
      rowsWritten: this.rowsWritten,
      maxRowsWritten: this.maxDailyRowsWritten,
      rowsRead: this.rowsRead,
      maxRowsRead: this.maxDailyRowsRead,
      maxEventRowsRead: this.maxEventRowsRead,
    };
  }
}

