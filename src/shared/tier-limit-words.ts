/**
 * A plan limit's counts and words (a 402 `tier_limit`). The server's English message (camel-builder tools, MCP and API
 * errors) and the web paywall's line come from the same sentences: the server fills them in English, and the web
 * passes its own `translate`. Every sentence here is also a key in web/src/i18n/*.json
 * (web/src/lib/tier-limit-words.test.ts checks that).
 *
 * Existing bots, servers, schedules and so on were grandfathered when the limits started (2026-11-30), so many people
 * are past a limit by more than one: the words say how many to pause or remove, on this plan or after upgrading.
 */
import type { TierResource } from "./paywall.ts";
import { PLAN_TIERS, tierLimits, type PaidTier, type PlanTier, type TierLimits } from "./tiers.ts";

export type Translate = (source: string, values?: Record<string, string | number>) => string;

/** English: the source sentence with its placeholders filled. */
export const english: Translate = (source, values = {}) =>
  source.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (token, name: string) => (Object.hasOwn(values, name) ? String(values[name]) : token));

export const COUNTED_RESOURCES = ["bot", "byob", "server", "schedule", "page", "collaborator"] as const;
export type CountedResource = (typeof COUNTED_RESOURCES)[number];

export const RESOURCE_LIMIT_KEYS = {
  bot: "maxLiveBots",
  byob: "maxByobApps",
  server: "maxServersPerBot",
  schedule: "maxSchedulesPerBot",
  page: "maxPagesPerBot",
  collaborator: "maxCollaboratorsPerBot",
} as const satisfies Record<CountedResource, keyof TierLimits>;

/** A refused addition: what the plan allows, what there is, and the ways past it. */
export interface TierLimitCounts {
  resource: TierResource;
  tier: PlanTier;
  /** The cheapest plan it fits on; null when none does. */
  requiredTier: PaidTier | null;
  /** The current plan's limit. */
  limit: number;
  /** How many there are now. */
  current: number;
  /** How many this adds. */
  adding: number;
  /** How many to pause or remove to make room on the current plan: current + adding - limit. */
  needed: number;
  /** The plan to suggest: requiredTier, or when none fits, the cheapest plan with the highest limit above this one's. Null when no plan raises it. */
  upgradeTier: PaidTier | null;
  /** How many to pause or remove after upgrading to upgradeTier: 0 when it fits there, null without an upgradeTier. */
  upgradeNeeded: number | null;
  /**
   * Set when an editor's change was refused: the limit is the bot owner's plan's (tier and counts are the owner's), and
   * only the owner can upgrade it, so the editor is offered nothing to buy.
   */
  editor?: true;
}

const capOf = (tier: PlanTier, resource: CountedResource) => tierLimits(tier)[RESOURCE_LIMIT_KEYS[resource]];

/** The counts when `adding` more doesn't fit the plan; null when it fits. */
export function tierLimitCounts(resource: CountedResource, tier: PlanTier, current: number, adding = 1): TierLimitCounts | null {
  const limit = capOf(tier, resource);
  const total = current + adding;
  if (limit === null || total <= limit) return null;
  const paid = PLAN_TIERS.filter((t): t is PaidTier => t !== "free");
  const requiredTier = paid.find(t => {
    const cap = capOf(t, resource);
    return cap === null || total <= cap;
  }) ?? null;
  let upgradeTier: PaidTier | null = requiredTier;
  let upgradeNeeded: number | null = requiredTier ? 0 : null;
  if (!requiredTier) {
    // No plan fits, so every cap is a number. The cheapest plan with the highest limit, when that's above this plan's.
    let best = limit;
    for (const t of paid) {
      const cap = capOf(t, resource)!;
      if (cap > best) [best, upgradeTier] = [cap, t];
    }
    upgradeNeeded = upgradeTier ? total - best : null;
  }
  return { resource, tier, requiredTier, limit, current, adding, needed: total - limit, upgradeTier, upgradeNeeded };
}

interface ResourceWords {
  /** At the limit, when it is 1. */
  reachedOne: string;
  reached: string;
  /** Past the limit already (grandfathered). */
  over: string;
  /** Under it, but this adds more than fits. */
  wouldMake: string;
  roomOne: string;
  room: string;
  /** No plan fits: make room here, or upgrade and make less room. */
  roomOrUpgrade: string;
  /** For a plan that includes none. */
  none?: NoneWords;
}

interface NoneWords {
  notIncluded: string;
  have: string;
  upgradeRoomOne: string;
  upgradeRoom: string;
}

/** Every sentence, by what it's for. These strings are the i18n keys. */
export const TIER_LIMIT_WORDS = {
  freePlan: "Free plan",
  upgrade: {
    plusOrPro: "Upgrade to camelBot Plus for up to {plus}, or camelBot Pro for up to {pro}.",
    plusOneOrPro: "Upgrade to camelBot Plus for 1, or camelBot Pro for up to {pro}.",
    plusOrProSame: "Upgrade to camelBot Plus or camelBot Pro for up to {limit}.",
    plusOrProNoLimit: "Upgrade to camelBot Plus or camelBot Pro to remove the limit.",
    plusThenProNoLimit: "Upgrade to camelBot Plus for up to {plus}, or camelBot Pro to remove the limit.",
    pro: "Upgrade to camelBot Pro for up to {pro}.",
    proNoLimit: "Upgrade to camelBot Pro to remove the limit.",
  },
  /** For a resource without its own words for a plan that includes none (none today: only apps and editors are 0 on Free). */
  none: {
    notIncluded: "This isn't included in your {plan}.",
    have: "Your {plan} doesn't include this, but you have {current}.",
    upgradeRoomOne: "Upgrade to {plan} and remove one to make room.",
    upgradeRoom: "Upgrade to {plan} and remove {count} to make room.",
  } satisfies NoneWords,
  publicLink: "Public install links come with camelBot Pro. Existing links keep working. Upgrade to camelBot Pro to turn on a new one.",
  /** For an editor: the owner's plan, which only the owner can change. Schedules and pages are theirs to trim. */
  editor: {
    resources: {
      bot: "This counts toward the owner's plan, which has no room for another live bot.",
      byob: "This counts toward the owner's plan, which has no room for another custom Discord app.",
      server: "This counts toward the owner's plan, which has no room for this bot in another server.",
      schedule: "This counts toward the owner's plan, which allows {limit} repeating schedules per bot.",
      page: "This counts toward the owner's plan, which allows {limit} custom pages per bot.",
      collaborator: "This counts toward the owner's plan, which has no room for another editor on this bot.",
    } satisfies Record<CountedResource, string>,
    publicLink: "Public install links need the bot's owner to have camelBot Pro.",
    askUpgrade: "Ask the owner to make room or upgrade their plan.",
    askRoom: "Ask the owner to make room.",
    orAskUpgrade: "Or ask the owner to upgrade their plan.",
  },
  resources: {
    bot: {
      reachedOne: "You've reached your {plan} limit of 1 live bot. Existing bots stay online.",
      reached: "You've reached your {plan} limit of {limit} live bots. Existing bots stay online.",
      over: "You have {current} live bots, over your {plan} limit of {limit}. Existing bots stay online.",
      wouldMake: "That would make {total} live bots, over your {plan} limit of {limit}.",
      roomOne: "Pause a bot to make room.",
      room: "Pause {count} bots to make room.",
      roomOrUpgrade: "Pause {count} bots to make room, or upgrade to {plan} and pause {upgradeCount}.",
    },
    byob: {
      reachedOne: "You've reached your {plan} limit of 1 custom Discord app. Existing apps stay online.",
      reached: "You've reached your {plan} limit of {limit} custom Discord apps. Existing apps stay online.",
      over: "You have {current} custom Discord apps, over your {plan} limit of {limit}. Existing apps stay online.",
      wouldMake: "That would make {total} custom Discord apps, over your {plan} limit of {limit}.",
      roomOne: "Remove an unused app to make room.",
      room: "Remove {count} unused apps to make room.",
      roomOrUpgrade: "Remove {count} unused apps to make room, or upgrade to {plan} and remove {upgradeCount}.",
      none: {
        notIncluded: "Custom Discord apps aren't included in your {plan}.",
        have: "Your {plan} doesn't include custom Discord apps, but you have {current}. Existing apps stay online.",
        upgradeRoomOne: "Upgrade to {plan} and remove an unused app to make room.",
        upgradeRoom: "Upgrade to {plan} and remove {count} unused apps to make room.",
      },
    },
    server: {
      reachedOne: "You've reached your {plan} limit of 1 server per bot. Existing servers stay connected.",
      reached: "You've reached your {plan} limit of {limit} servers per bot. Existing servers stay connected.",
      over: "This bot is in {current} servers, over your {plan} limit of {limit} per bot. Existing servers stay connected.",
      wouldMake: "That would put this bot in {total} servers, over your {plan} limit of {limit} per bot.",
      roomOne: "Remove a server to make room.",
      room: "Remove {count} servers to make room.",
      roomOrUpgrade: "Remove {count} servers to make room, or upgrade to {plan} and remove {upgradeCount}.",
    },
    schedule: {
      reachedOne: "You've reached your {plan} limit of 1 repeating schedule per bot. Existing schedules keep running.",
      reached: "You've reached your {plan} limit of {limit} repeating schedules per bot. Existing schedules keep running.",
      over: "This bot has {current} repeating schedules, over your {plan} limit of {limit} per bot. Existing schedules keep running.",
      wouldMake: "That would give this bot {total} repeating schedules, over your {plan} limit of {limit} per bot.",
      roomOne: "Remove a repeating schedule to make room.",
      room: "Remove {count} repeating schedules to make room.",
      roomOrUpgrade: "Remove {count} repeating schedules to make room, or upgrade to {plan} and remove {upgradeCount}.",
    },
    page: {
      reachedOne: "You've reached your {plan} limit of 1 custom page per bot. Existing pages stay editable.",
      reached: "You've reached your {plan} limit of {limit} custom pages per bot. Existing pages stay editable.",
      over: "This bot has {current} custom pages, over your {plan} limit of {limit} per bot. Existing pages stay editable.",
      wouldMake: "That would give this bot {total} custom pages, over your {plan} limit of {limit} per bot.",
      roomOne: "Combine or remove a page to make room.",
      room: "Combine or remove {count} pages to make room.",
      roomOrUpgrade: "Combine or remove {count} pages to make room, or upgrade to {plan} and combine or remove {upgradeCount}.",
    },
    collaborator: {
      reachedOne: "You've reached your {plan} limit of 1 editor per bot. Existing editors keep access.",
      reached: "You've reached your {plan} limit of {limit} editors per bot. Existing editors keep access.",
      over: "This bot has {current} editors and invites, over your {plan} limit of {limit} per bot. Existing editors keep access.",
      wouldMake: "That would give this bot {total} editors and invites, over your {plan} limit of {limit} per bot.",
      roomOne: "Remove an editor or cancel a pending invite to make room.",
      room: "Remove {count} editors or pending invites to make room.",
      roomOrUpgrade: "Remove {count} editors or pending invites to make room, or upgrade to {plan} and remove {upgradeCount}.",
      none: {
        notIncluded: "Editors aren't included in your {plan}.",
        have: "Your {plan} doesn't include editors, but this bot has {current}, counting pending invites. Existing editors keep access.",
        upgradeRoomOne: "Upgrade to {plan} and remove an editor or cancel a pending invite to make room.",
        upgradeRoom: "Upgrade to {plan} and remove {count} editors or pending invites to make room.",
      },
    },
  } satisfies Record<CountedResource, ResourceWords>,
};

/** Every sentence above, for checking the catalogs. */
export function tierLimitSentences(): string[] {
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(TIER_LIMIT_WORDS);
  return out;
}

const isCounted = (resource: TierResource): resource is CountedResource => (COUNTED_RESOURCES as readonly string[]).includes(resource);

/** The upgrade sentence when a plan fits. */
function upgradeLine(resource: CountedResource, required: PaidTier, t: Translate): string {
  const words = TIER_LIMIT_WORDS.upgrade;
  const plus = capOf("plus", resource);
  const pro = capOf("pro", resource);
  if (required === "pro") return pro === null ? t(words.proNoLimit) : t(words.pro, { pro });
  if (plus === null) return t(words.plusOrProNoLimit);
  if (pro === null) return t(words.plusThenProNoLimit, { plus });
  if (plus === pro) return t(words.plusOrProSame, { limit: plus });
  return plus === 1 ? t(words.plusOneOrPro, { pro }) : t(words.plusOrPro, { plus, pro });
}

/**
 * The words for a refusal: what there is against the plan's limit, then the way past it (upgrade when a plan fits,
 * otherwise how many to pause or remove, here or after upgrading). An editor's are about the owner's plan.
 * Null for a resource without words (capacity).
 */
export function tierLimitWords(detail: TierLimitCounts, t: Translate = english): string | null {
  if (detail.editor) return editorWords(detail, t);
  if (detail.resource === "public_link") return t(TIER_LIMIT_WORDS.publicLink);
  if (!isCounted(detail.resource)) return null;
  const words: ResourceWords = TIER_LIMIT_WORDS.resources[detail.resource];
  const { limit, current, adding, needed, requiredTier, upgradeTier, upgradeNeeded } = detail;
  const plan = detail.tier === "free" ? t(TIER_LIMIT_WORDS.freePlan) : tierLimits(detail.tier).name;
  const upgradePlan = upgradeTier ? tierLimits(upgradeTier).name : null;
  const none = limit === 0 ? (words.none ?? TIER_LIMIT_WORDS.none) : null;
  const parts: string[] = [];

  if (none) parts.push(current > 0 ? t(none.have, { plan, current }) : t(none.notIncluded, { plan }));
  else if (current > limit) parts.push(t(words.over, { plan, current, limit }));
  else if (current === limit) parts.push(limit === 1 ? t(words.reachedOne, { plan }) : t(words.reached, { plan, limit }));
  else parts.push(t(words.wouldMake, { plan, total: current + adding, limit }));

  if (requiredTier) parts.push(upgradeLine(detail.resource, requiredTier, t));
  else if (none) {
    // Nothing fits on a plan that includes none, so making room only works after upgrading.
    if (upgradePlan && upgradeNeeded !== null) {
      parts.push(upgradeNeeded === 1 ? t(none.upgradeRoomOne, { plan: upgradePlan }) : t(none.upgradeRoom, { plan: upgradePlan, count: upgradeNeeded }));
    }
  } else if (upgradePlan && upgradeNeeded !== null) {
    // Here `needed` is at least 2: the upgrade's limit is higher and still leaves at least one to pause.
    parts.push(t(words.roomOrUpgrade, { count: needed, plan: upgradePlan, upgradeCount: upgradeNeeded }));
  } else parts.push(needed === 1 ? t(words.roomOne) : t(words.room, { count: needed }));

  return sentences(parts);
}

/** Japanese sentences run on without a space. */
const sentences = (parts: string[]) => parts.join(" ").replace(/(?<=[。！？]) /g, "");

/** An editor's refusal: the owner's plan is full. Schedules and pages are in the code they edit, so they can trim those. */
function editorWords(detail: TierLimitCounts, t: Translate): string | null {
  const words = TIER_LIMIT_WORDS.editor;
  if (detail.resource === "public_link") return t(words.publicLink);
  if (!isCounted(detail.resource)) return null;
  const { resource, limit, needed, upgradeTier } = detail;
  const parts = [t(words.resources[resource], { limit })];
  if ((resource === "schedule" || resource === "page") && limit > 0) {
    const room: ResourceWords = TIER_LIMIT_WORDS.resources[resource];
    parts.push(needed === 1 ? t(room.roomOne) : t(room.room, { count: needed }));
    if (upgradeTier) parts.push(t(words.orAskUpgrade));
  } else parts.push(t(upgradeTier ? words.askUpgrade : words.askRoom));
  return sentences(parts);
}
