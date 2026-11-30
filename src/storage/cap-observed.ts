import type { Db } from "../db.ts";
import { opsEvent } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";

export interface CapObservation {
  cap: string;
  limit: number;
  value: number;
  day: string;
  level?: "warning" | "limit";
  enforced?: boolean;
}

export interface CapReportContext {
  bot?: string;
  owner?: string | null;
  db?: Db;
  node?: string;
  background?: (work: Promise<unknown>, label?: string) => void;
}

/**
 * Write the `sqlite_cap_observed` ops event once per bot, cap, level and UTC day across every isolate and node: the first to
 * insert the (bot, cap, day) row (migrations/*_cap_observed_days.sql) writes it, and the rest find the row taken. The
 * in-memory sets below only spare most of the database round trips. If the claim itself fails, the event is written
 * anyway (a repeat is better than a missed cap).
 */
export async function recordCapObserved(db: Db, bot: string, observation: Omit<CapObservation, "day"> & { day: string }, node: string | null = null): Promise<void> {
  const detail = { cap: observation.cap, limit: observation.limit, value: observation.value, day: observation.day,
    ...(observation.level ? { level: observation.level } : {}),
    ...(observation.enforced !== undefined ? { enforced: observation.enforced } : {}) };
  if (/^\d{4}-\d{2}-\d{2}$/.test(observation.day)) {
    try {
      const claimed = await db.query("insert into cap_observed_days (bot, cap, level, day) values ($1, $2, $3, $4::date) on conflict do nothing returning 1", [bot, observation.cap, observation.level ?? "limit", observation.day]);
      if (!claimed.rowCount) return;
    } catch (error) {
      console.error(JSON.stringify({ type: "cap_observed_claim_failed", bot, error: (error as Error).message }));
    }
  }
  await opsEvent(db, "sqlite_cap_observed", bot, detail, node);
}

type Sink = (bot: string, observation: CapObservation) => void;

const limitNames = new Map([
  ["daily_write", "bot_capacity_writes"],
  ["daily_read", "bot_capacity_reads"],
  ["event_read", "bot_capacity_event_reads"],
  ["storage_bytes", "bot_capacity_storage"],
]);

let sink: Sink | null = null;
let warningSink: Sink | null = null;
const seenLimits = new Set<string>();
const seenWarnings = new Set<string>();
let lastPruned = "";

export function setCapObservedSink(next: Sink | null): void {
  sink = next;
  seenLimits.clear();
}

export function setCapWarningSink(next: Sink | null): void {
  warningSink = next;
  seenWarnings.clear();
}

/** Deliver each level once per bot, cap and UTC day, including reports from failed executions. */
export function reportCapsObserved(
  shard: string | undefined,
  rawCaps: unknown,
  rawWarnings?: unknown,
  ctx?: CapReportContext,
  overrideSink?: Sink,
): void {
  const bot = ctx?.bot ?? shard;
  if (!bot || (!Array.isArray(rawCaps) && !Array.isArray(rawWarnings))) return;
  const targetSink = overrideSink ?? sink;
  const today = new Date().toISOString().slice(0, 10);
  if (lastPruned !== today) {
    // Keep yesterday too: a response in flight at midnight can arrive after today's first.
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    for (const seen of [seenLimits, seenWarnings]) for (const key of seen) if (key < yesterday) seen.delete(key);
    lastPruned = today;
  }

  for (const [level, items, seen] of [["limit", rawCaps, seenLimits], ["warning", rawWarnings, seenWarnings]] as const) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      try {
        if (typeof item?.cap !== "string" || typeof item.day !== "string") continue;
        const key = `${item.day}:${bot}:${level}:${item.cap}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const observation = { cap: item.cap, limit: Number(item.limit) || 0, value: Number(item.value) || 0, day: item.day, level,
          ...(level === "limit" && typeof item.enforced === "boolean" ? { enforced: item.enforced } : {}) };
        console.log(JSON.stringify({ type: level === "limit" ? "sqlite_cap_observed" : "sqlite_cap_warning", bot, ...observation }));
        if (level === "limit") {
          const name = limitNames.get(observation.cap);
          if (name) limitHit(name, bot, ctx?.owner ?? null, observation.limit);
          if (targetSink) { targetSink(bot, observation); continue; }
        }
        if (ctx?.db) {
          const write = recordCapObserved(ctx.db, bot, observation, ctx.node ?? null);
          ctx.background?.(write, "bot_capacity_observation");
        }
        if (level === "warning") warningSink?.(bot, observation);
      } catch (error) {
        console.error(JSON.stringify({ type: "sqlite_cap_report_failed", error: (error as Error).message }));
      }
    }
  }
}
