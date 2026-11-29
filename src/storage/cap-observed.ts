/**
 * SQLite usage caps are OBSERVE-ONLY (workerd/src/bot-shard-do.ts SQLITE_CAP_ENFORCEMENT = false; Miguel turns it back
 * on): a bot over a cap keeps running. BotShardDO reports the first crossing of each cap per UTC day with an event's
 * result (`capsObserved`); the node registers a sink here that records the ops_event `sqlite_cap_observed`.
 */
export interface CapObservation { cap: string; limit: number; value: number; day: string }
type Sink = (bot: string, observation: CapObservation) => void;

let sink: Sink | null = null;
const seen = new Set<string>();

export function setCapObservedSink(next: Sink | null): void {
  sink = next;
  seen.clear();
}

/** Called with the shard (the bot's id) and a result's `capsObserved`; once per bot, cap and day, never throws. */
export function reportCapsObserved(bot: string | undefined, raw: unknown, overrideSink?: Sink): void {
  if (!bot || !Array.isArray(raw)) return;
  const target = overrideSink ?? sink;
  for (const item of raw) {
    try {
      const o = item as Partial<CapObservation>;
      if (typeof o?.cap !== "string" || typeof o.day !== "string") continue;
      const key = `${o.day}:${bot}:${o.cap}`;
      if (seen.has(key)) continue;
      for (const k of seen) if (!k.startsWith(o.day)) seen.delete(k);
      seen.add(key);
      const observation = { cap: o.cap, limit: Number(o.limit) || 0, value: Number(o.value) || 0, day: o.day };
      console.log(JSON.stringify({ type: "sqlite_cap_observed", bot, ...observation }));
      target?.(bot, observation);
    } catch (error) {
      console.error(JSON.stringify({ type: "sqlite_cap_report_failed", error: (error as Error).message }));
    }
  }
}
