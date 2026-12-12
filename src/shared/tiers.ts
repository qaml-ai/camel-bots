/**
 * Plan tiers and capacity/feature limits for Free, camelBot Plus ($9.99/mo), and camelBot Pro ($19.99/mo).
 *
 * No server imports: the web app imports this file directly as `@shared/tiers`.
 * User-facing copy describes bot database & traffic limits as "Standard / High / Scale capacity"
 * rather than raw Durable Object / SQLite internals.
 */

export const PLAN_TIERS = ["free", "plus", "pro"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export type PaidTier = Exclude<PlanTier, "free">;
export type CapacityLabel = "Standard" | "High" | "Scale";

export interface TierLimits {
  readonly tier: PlanTier;
  readonly name: string;
  readonly priceUsd: number;
  /** Monthly AI credit allowance. Paid tiers REPLACE (never stack on) the Free allowance. */
  readonly monthlyCredits: number;
  /** One-time welcome credits granted to new Free accounts (expires after welcomeDays). */
  readonly welcomeCredits: number;
  readonly welcomeDays: number;
  /** Maximum active/unpaused bots an owner can create (existing pre-launch bots are grandfathered). */
  readonly maxLiveBots: number;
  /** Maximum custom Discord apps (BYOB) an owner can connect (existing pre-launch apps are grandfathered). */
  readonly maxByobApps: number;
  /** Maximum Discord servers per bot; null means unlimited (existing pre-launch installs are grandfathered). */
  readonly maxServersPerBot: number | null;
  /** Whether the owner may enable public install links for their bots. */
  readonly publicLinksAllowed: boolean;
  /** How many bots have "Made with camelAI" removed for free; null means all bots. */
  readonly madeWithFreeBots: number | null;
  /** Maximum user-defined schedules per bot (excluding internal core:sweep). */
  readonly maxSchedulesPerBot: number;
  /** Maximum custom web UI pages per bot. */
  readonly maxPagesPerBot: number;
  /** Maximum invited collaborators per bot. */
  readonly maxCollaboratorsPerBot: number;
  /** User-facing bot database & traffic capacity tier name. */
  readonly capacityLabel: CapacityLabel;
  /** Per-shard bot database daily write row cap. */
  readonly sqliteMaxDailyRowsWritten: number;
  /** Per-shard bot database daily read row cap. */
  readonly sqliteMaxDailyRowsRead: number;
  /** Per-shard bot database per-event read row cap. */
  readonly sqliteMaxEventRowsRead: number;
  /** Per-shard bot database storage ceiling in bytes. */
  readonly sqliteMaxStorageBytes: number;
}

const MiB = 1024 * 1024;

export const TIER_LIMITS: Readonly<Record<PlanTier, TierLimits>> = Object.freeze({
  free: Object.freeze({
    tier: "free",
    name: "Free",
    priceUsd: 0,
    monthlyCredits: 100,
    welcomeCredits: 125,
    welcomeDays: 14,
    maxLiveBots: 1,
    maxByobApps: 1,
    maxServersPerBot: null,
    publicLinksAllowed: false,
    madeWithFreeBots: 0,
    maxSchedulesPerBot: 3,
    maxPagesPerBot: 2,
    maxCollaboratorsPerBot: 0,
    capacityLabel: "Standard",
    sqliteMaxDailyRowsWritten: 10_000,
    sqliteMaxDailyRowsRead: 5_000_000,
    sqliteMaxEventRowsRead: 100_000,
    sqliteMaxStorageBytes: 25 * MiB,
  }),
  plus: Object.freeze({
    tier: "plus",
    name: "camelBot Plus",
    priceUsd: 9.99,
    monthlyCredits: 1_000,
    welcomeCredits: 0,
    welcomeDays: 0,
    maxLiveBots: 5,
    maxByobApps: 5,
    maxServersPerBot: null,
    publicLinksAllowed: false,
    madeWithFreeBots: 5,
    maxSchedulesPerBot: 25,
    maxPagesPerBot: 10,
    maxCollaboratorsPerBot: 1,
    capacityLabel: "High",
    sqliteMaxDailyRowsWritten: 50_000,
    sqliteMaxDailyRowsRead: 25_000_000,
    sqliteMaxEventRowsRead: 500_000,
    sqliteMaxStorageBytes: 100 * MiB,
  }),
  pro: Object.freeze({
    tier: "pro",
    name: "camelBot Pro",
    priceUsd: 19.99,
    monthlyCredits: 2_200,
    welcomeCredits: 0,
    welcomeDays: 0,
    maxLiveBots: 15,
    maxByobApps: 15,
    maxServersPerBot: null,
    publicLinksAllowed: true,
    madeWithFreeBots: null,
    maxSchedulesPerBot: 100,
    maxPagesPerBot: 10,
    maxCollaboratorsPerBot: 5,
    capacityLabel: "Scale",
    sqliteMaxDailyRowsWritten: 250_000,
    sqliteMaxDailyRowsRead: 100_000_000,
    sqliteMaxEventRowsRead: 1_000_000,
    sqliteMaxStorageBytes: 400 * MiB,
  }),
});

export const tierLimits = (tier: PlanTier | null | undefined): TierLimits =>
  TIER_LIMITS[tier && tier in TIER_LIMITS ? tier : "free"];

/** Maps a subscription product key ("plan" = Plus, "pro" = Pro) to its PaidTier, or null for packs. */
export function paidTierOfProduct(product: string): PaidTier | null {
  if (product === "plan") return "plus";
  if (product === "pro") return "pro";
  return null;
}

/** Maps a PaidTier back to its canonical CreditProduct key. */
export function productOfPaidTier(tier: PaidTier): "plan" | "pro" {
  return tier === "pro" ? "pro" : "plan";
}

/** Numeric rank for comparing tiers (free < plus < pro). */
export function tierRank(tier: PlanTier): number {
  return tier === "pro" ? 2 : tier === "plus" ? 1 : 0;
}

/** The words of a plan capacity refusal (workerd/src/shard-quota.ts capacityErrorMessage). */
export const CAPACITY_REFUSAL = /reached its (?:daily database activity|database storage) capacity|exceeded the bot's per-event database activity capacity/;

export type TierRolloutMode = "off" | "team" | "on";

export function tierCapacityEnforced(mode: TierRolloutMode, owner: string | null, team: readonly string[]): boolean {
  return owner !== null && (mode === "on" || (mode === "team" && (owner.startsWith("pw_") || team.includes(owner))));
}

export function parseRolloutMode(value: string | undefined, fallback: TierRolloutMode = "off"): TierRolloutMode {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (normalized === "off" || normalized === "team" || normalized === "on") return normalized;
  throw new Error(`Invalid rollout mode "${value}": expected off, team, or on`);
}
