import { ApiError, type TierLimitDetail } from "../api/http.ts";
import { exceedsCustomPageLimit } from "../api/pages.ts";
import type { Db, Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { tierOfProduct } from "../shared/paywall.ts";
import { tierLimitCounts, tierLimitWords, type CountedResource } from "../shared/tier-limit-words.ts";
import { tierLimits, type PlanTier, type TierRolloutMode } from "../shared/tiers.ts";
import type { PaidCredits, Wallet } from "./credit-skus.ts";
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
  team?: readonly string[];
  paidCredits?: PaidCredits;
  resolveTier?: (owner: string) => Promise<PlanTier>;
}

export class TierGates {
  private readonly options: Options;
  private readonly team: Set<string>;
  constructor(options: Options) {
    this.options = options;
    this.team = new Set(options.team);
  }

  get enabled() { return this.options.mode !== "off"; }

  covered(owner: string) {
    return this.options.mode === "on" || (this.options.mode === "team" && (owner.startsWith("pw_") || this.team.has(owner)));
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

  private check(resource: CountedResource, owner: string, bot: string | null, tier: PlanTier, current: number, adding = 1) {
    const detail = tierLimitCounts(resource, tier, current, adding);
    if (!detail) return;
    limitHit(`tier_${resource}`, bot, owner, detail.limit);
    throw new TierLimitError(detail, tierLimitWords(detail)!);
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
    const detail: TierLimitDetail = {
      resource: "public_link", tier, requiredTier: "pro", limit: 0, current: 0,
      adding: 1, needed: 1, upgradeTier: "pro", upgradeNeeded: 0,
    };
    limitHit("tier_public_link", bot, owner, detail.limit);
    throw new TierLimitError(detail, tierLimitWords(detail)!);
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
