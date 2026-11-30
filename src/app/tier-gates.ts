import { ApiError, type TierLimitDetail } from "../api/http.ts";
import { exceedsCustomPageLimit } from "../api/pages.ts";
import type { Db, Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { tierOfProduct } from "../shared/paywall.ts";
import { PLAN_TIERS, tierLimits, type PlanTier, type TierLimits, type TierRolloutMode } from "../shared/tiers.ts";
import type { PaidCredits, Wallet } from "./credit-skus.ts";
import { isFounder } from "./founders.ts";
import { activeDiscordPlan } from "./discord-plan.ts";

export class TierLimitError extends ApiError {
  readonly tierLimit: TierLimitDetail;
  constructor(detail: TierLimitDetail, message: string) {
    super(402, "tier_limit", message);
    this.tierLimit = detail;
  }
}

export async function resolveDbPlanTier(db: Db | Sql, owner: string): Promise<PlanTier> {
  const plan = await activeDiscordPlan(db, owner);
  return plan ? tierOfProduct(plan.product) : "free";
}

interface Options {
  db: Db;
  mode: TierRolloutMode;
  paidCredits?: PaidCredits;
  resolveTier?: (owner: string) => Promise<PlanTier>;
}

const resources = {
  bot: {
    key: "maxLiveBots",
    singular: "live bot",
    plural: "live bots",
    stayLine: "Existing bots stay online",
    makeRoom: "pause a bot",
  },
  byob: {
    key: "maxByobApps",
    singular: "custom Discord app",
    plural: "custom Discord apps",
    stayLine: "Existing apps stay online",
    makeRoom: "remove an unused app",
  },
  server: {
    key: "maxServersPerBot",
    singular: "server per bot",
    plural: "servers per bot",
    stayLine: "Existing servers stay connected",
    makeRoom: "remove a server",
  },
  schedule: {
    key: "maxSchedulesPerBot",
    singular: "repeating schedule per bot",
    plural: "repeating schedules per bot",
    stayLine: "Existing schedules keep running",
    makeRoom: "remove a repeating schedule",
  },
  page: {
    key: "maxPagesPerBot",
    singular: "custom page per bot",
    plural: "custom pages per bot",
    stayLine: "Existing pages stay editable",
    makeRoom: "combine or remove a page",
  },
  collaborator: {
    key: "maxCollaboratorsPerBot",
    singular: "collaborator per bot",
    plural: "collaborators per bot",
    stayLine: "Existing collaborators keep access",
    makeRoom: "remove an editor or cancel a pending invite",
  },
} as const;
type Counted = keyof typeof resources;
const fits = (limits: TierLimits, resource: Counted, next: number) => {
  const limit = limits[resources[resource].key];
  return limit === null || next <= limit;
};

function tierLimitMessage(resource: Counted, tier: PlanTier, requiredTier: "plus" | "pro" | null, limit: number): string {
  const spec = resources[resource];
  const currentPlan = tier === "free" ? "Free plan" : tierLimits(tier).name;
  const plusLimit = tierLimits("plus")[spec.key];
  const proLimit = tierLimits("pro")[spec.key];
  const formatCap = (cap: number | null) => (cap === null ? "unlimited" : `up to ${cap}`);
  const unit = limit === 1 ? spec.singular : spec.plural;
  if (limit === 0) {
    if (requiredTier === "plus") {
      return `${spec.plural[0]!.toUpperCase()}${spec.plural.slice(1)} aren't included on the ${currentPlan}. Upgrade to camelBot Plus for ${formatCap(plusLimit)}, or camelBot Pro for ${formatCap(proLimit)}.`;
    }
    return `${spec.plural[0]!.toUpperCase()}${spec.plural.slice(1)} require camelBot Pro. Upgrade to Pro for ${formatCap(proLimit)}.`;
  }
  if (requiredTier === "plus") {
    const proPart = proLimit !== plusLimit ? `, or camelBot Pro for ${formatCap(proLimit)}` : "";
    return `You've reached your ${currentPlan} limit of ${limit} ${unit}. ${spec.stayLine} — upgrade to camelBot Plus for ${formatCap(plusLimit)}${proPart}.`;
  }
  if (requiredTier === "pro") {
    return `You've reached your ${currentPlan} limit of ${limit} ${unit}. ${spec.stayLine} — upgrade to camelBot Pro for ${formatCap(proLimit)}.`;
  }
  return `You've reached your ${currentPlan} limit of ${limit} ${unit}. ${spec.stayLine} — ${spec.makeRoom} to make room.`;
}

/**
 * Whether plan limits apply to `owner`: never to a founder (src/app/founders.ts); in `team` mode only to
 * operator-made `pw_` test accounts; in `on` mode to everyone else. The bots' database caps have their own switch
 * (TIER_CAPACITY, src/app/dispatcher.ts), which never caps a founder either.
 */
export function tierCovered(mode: TierRolloutMode, owner: string | null): boolean {
  return !isFounder(owner) && (mode === "on" || (mode === "team" && owner?.startsWith("pw_") === true));
}

export class TierGates {
  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
  }

  get enabled() { return this.options.mode !== "off"; }

  covered(owner: string) {
    return tierCovered(this.options.mode, owner);
  }

  async tierOf(owner: string, context: { sql?: Db | Sql; wallet?: { plan: Wallet["plan"]; balance: number | null } | null } = {}): Promise<PlanTier> {
    const sql = context.sql ?? this.options.db;
    if (this.options.resolveTier) return this.options.resolveTier(owner);
    // /api/me already made a bounded wallet read. A timeout falls straight back to the entitlement records.
    if (context.wallet) return context.wallet.balance === null ? resolveDbPlanTier(sql, owner) : context.wallet.plan?.tier ?? "free";
    const paid = this.options.paidCredits;
    if (paid) {
      if (sql !== this.options.db && paid.tierInTransaction) return paid.tierInTransaction(owner, sql);
      try { return (await paid.wallet(owner)).plan?.tier ?? "free"; }
      catch { /* The stored entitlement still determines access when the wallet is unavailable. */ }
    }
    return resolveDbPlanTier(sql, owner);
  }

  private check(resource: Counted, owner: string, bot: string | null, tier: PlanTier, current: number, adding = 1) {
    const limits = tierLimits(tier);
    if (fits(limits, resource, current + adding)) return;
    const limit = limits[resources[resource].key]!;
    const requiredTier = PLAN_TIERS.filter(t => t !== "free").find(t => fits(tierLimits(t), resource, current + adding)) ?? null;
    limitHit(`tier_${resource}`, bot, owner, limit);
    throw new TierLimitError({ resource, tier, requiredTier, limit, current },
      tierLimitMessage(resource, tier, requiredTier, limit));
  }

  async assertCanCreateBot(owner: string, sql: Db | Sql = this.options.db) {
    if (!this.covered(owner)) return;
    const { rows: [row] } = await sql.query("select count(*)::int as n from app_bots where owner = $1 and not paused", [owner]);
    this.check("bot", owner, null, await this.tierOf(owner, { sql }), row.n);
  }

  async assertCanUnpauseBot(owner: string, bot: string, sql: Db | Sql = this.options.db) {
    if (!this.covered(owner)) return;
    const { rows: [row] } = await sql.query("select count(*)::int as n from app_bots where owner = $1 and not paused and bot <> $2", [owner, bot]);
    this.check("bot", owner, bot, await this.tierOf(owner, { sql }), row.n);
  }

  async assertCanConnectByobApp(owner: string, currentCount: number, sql: Db | Sql = this.options.db) {
    if (this.covered(owner)) this.check("byob", owner, null, await this.tierOf(owner, { sql }), currentCount);
  }

  async assertCanBindNewServer(owner: string, bot: string, guild: string, sql: Db | Sql = this.options.db) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner, { sql });
    if (tierLimits(tier).maxServersPerBot === null) return;
    const { rows: [row] } = await sql.query("select count(distinct guild)::int as n from discord_bindings where bot = $1 and guild <> $2", [bot, guild]);
    this.check("server", owner, bot, tier, row.n);
  }

  async assertCanEnablePublicLink(owner: string, bot: string, sql: Db | Sql = this.options.db) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner, { sql });
    if (tierLimits(tier).publicLinksAllowed) return;
    limitHit("tier_public_link", bot, owner, 0);
    throw new TierLimitError({ resource: "public_link", tier, requiredTier: "pro", limit: 0, current: 0 },
      "Public install links are included with camelBot Pro. Existing active links stay on — upgrade to camelBot Pro to enable a new public link.");
  }

  async assertCanAddSchedule(owner: string, bot: string, currentCount: number, adding = 1, sql: Db | Sql = this.options.db) {
    if (adding > 0 && this.covered(owner)) this.check("schedule", owner, bot, await this.tierOf(owner, { sql }), currentCount, adding);
  }

  /** Check the final repeating schedules. A manifest can also take over a dynamic schedule's name. */
  async assertManifestSchedules(bot: string, names: readonly string[], sql: Db | Sql = this.options.db) {
    const wanted = [...new Set(names)].filter(name => name !== "core:sweep");
    if (!this.enabled || !wanted.length) return;
    const { rows: [row] } = await sql.query(`select b.owner,
      count(*) filter (where s.source = 'manifest' and s.name = any($2::text[]))::int as staying,
      count(*) filter (where s.source = 'dynamic' and (s.guild is not null or s.name <> all($2::text[])))::int as dynamic
      from app_bots b left join bot_schedules s on s.bot = b.bot and s.name <> 'core:sweep' and s.source in ('manifest', 'dynamic')
      where b.bot = $1 group by b.owner`, [bot, wanted]);
    if (row && wanted.length > row.staying) await this.assertCanAddSchedule(row.owner, bot, row.dynamic + row.staying, wanted.length - row.staying, sql);
  }

  async assertCanAddCustomPages(owner: string, bot: string, nextPaths: readonly string[], existingPaths: ReadonlySet<string>) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner);
    const { exceeded, current, added } = exceedsCustomPageLimit(nextPaths, existingPaths, tierLimits(tier).maxPagesPerBot);
    if (exceeded) this.check("page", owner, bot, tier, current, added.length);
  }

  async assertCanInviteCollaborator(owner: string, bot: string, currentCount: number, sql: Db | Sql = this.options.db) {
    if (this.covered(owner)) this.check("collaborator", owner, bot, await this.tierOf(owner, { sql }), currentCount);
  }
}
