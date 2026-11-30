/**
 * How much more bot database a paid plan gives than Free, as people read it ("4× the storage, 5× the traffic"), from
 * src/shared/tiers.ts. Traffic is the rows a bot's database reads and writes in a day; a plan's traffic is the lesser
 * of the two, so the number is never more than it gives.
 *
 * No server imports: the web app imports this file too, as `@shared/capacity`.
 */
import { TIER_LIMITS, type PaidTier } from "./tiers.ts";

export function capacityTimes(tier: PaidTier): { storage: number; traffic: number } {
  const free = TIER_LIMITS.free, plan = TIER_LIMITS[tier];
  return {
    storage: Math.floor(plan.sqliteMaxStorageBytes / free.sqliteMaxStorageBytes),
    traffic: Math.floor(Math.min(plan.sqliteMaxDailyRowsRead / free.sqliteMaxDailyRowsRead, plan.sqliteMaxDailyRowsWritten / free.sqliteMaxDailyRowsWritten)),
  };
}
