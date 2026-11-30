import { ApiError, type TierLimitDetail } from "../api/http.ts";
import { exceedsCustomPageLimit } from "../api/pages.ts";
import type { Db, Sql } from "../db.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { tierOfProduct } from "../shared/paywall.ts";
import { tierLimitCounts, tierLimitWords, type CountedResource } from "../shared/tier-limit-words.ts";
import { tierLimits, type PlanTier, type TierRolloutMode } from "../shared/tiers.ts";
import type { PaidCredits, Wallet } from "./credit-skus.ts";
import { isFounder } from "./founders.ts";
import { activeDiscordPlan } from "./discord-plan.ts";
import { lockPublicBot } from "../discord/public-consent.ts";

export class TierLimitError extends ApiError {
  readonly tierLimit: TierLimitDetail;
  constructor(detail: TierLimitDetail, message: string) {
    super(402, "tier_limit", message);
    this.tierLimit = detail;
  }
}

/** Discord and MCP show the upgrade link only to someone who can use it. */
export function tierLimitMessage(error: unknown, publicUrl: string): string {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof TierLimitError && !error.tierLimit.editor && error.tierLimit.upgradeTier
    ? `${message} See plans at ${publicUrl.replace(/\/+$/, "")}/credits.`
    : message;
}

export const LIVE_BOT_SQL = "not b.paused and exists (select 1 from bot_releases r where r.bot = b.bot)";

export async function lockLiveBots(sql: Sql, owner: string) {
  await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`live-bots:${owner}`]);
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

  // An omitted actor is a system operation. A null actor is an unidentified public installer.
  private async refuse(detail: TierLimitDetail, owner: string, bot: string | null, sql: Db | Sql, actor?: string | null): Promise<never> {
    limitHit(`tier_${detail.resource}`, bot, owner, detail.limit);
    if (actor !== undefined && actor !== owner) {
      const editor = actor && bot && (await sql.query("select 1 from bot_collaborators where bot = $1 and person = $2", [bot, actor])).rowCount;
      if (!editor) throw new ApiError(409, "bot_at_limit", detail.resource === "server" ? "This bot can't join more servers right now." : "This bot can't take on more right now.");
      detail.editor = true;
    }
    throw new TierLimitError(detail, tierLimitWords(detail)!);
  }

  async check(resource: CountedResource, owner: string, bot: string | null, tier: PlanTier, current: number, adding = 1, sql: Db | Sql = this.options.db, actor?: string | null) {
    const detail = tierLimitCounts(resource, tier, current, adding);
    if (detail) await this.refuse(detail, owner, bot, sql, actor);
  }

  private async checkLiveBots(owner: string, bot: string, sql: Db | Sql, actor?: string) {
    const { rows: [row] } = await sql.query(`select count(*)::int as n from app_bots b where b.owner = $1 and b.bot <> $2 and ${LIVE_BOT_SQL}`, [owner, bot]);
    await this.check("bot", owner, bot, await this.tierOf(owner, { sql }), row.n, 1, sql, actor);
  }

  /** In the release transaction, serialize with transfers and resumes before checking the first release. */
  async assertCanGoLive(bot: string, transaction?: Sql, actor?: string) {
    if (!this.enabled) return;
    const sql = transaction ?? this.options.db;
    // The public-link lock before the bot's row, the order a rename takes them (pg-directory upsertBot), so a release
    // and a rename of the same bot can't deadlock. Versions.release takes it again; an advisory transaction lock nests.
    if (transaction) await lockPublicBot(transaction, bot);
    const { rows: [b] } = await sql.query(`select owner, paused from app_bots where bot = $1${transaction ? " for no key update" : ""}`, [bot]);
    if (!b || b.paused || !this.covered(b.owner)) return;
    if ((await sql.query("select 1 from bot_releases where bot = $1", [bot])).rowCount) return;
    if (transaction) await lockLiveBots(transaction, b.owner);
    await this.checkLiveBots(b.owner, bot, sql, actor);
  }

  async assertCanUnpauseBot(owner: string, bot: string, sql: Db | Sql = this.options.db, actor?: string) {
    if (!this.covered(owner) || !(await sql.query("select 1 from bot_releases where bot = $1", [bot])).rowCount) return;
    await this.checkLiveBots(owner, bot, sql, actor);
  }

  async assertCanConnectByobApp(owner: string, currentCount: number, sql: Db | Sql = this.options.db) {
    if (this.covered(owner)) await this.check("byob", owner, null, await this.tierOf(owner, { sql }), currentCount);
  }

  async assertCanBindNewServer(owner: string, bot: string, guild: string, sql: Db | Sql = this.options.db, actor?: string | null) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner, { sql });
    if (tierLimits(tier).maxServersPerBot === null) return;
    const { rows: [row] } = await sql.query("select count(distinct guild)::int as n from discord_bindings where bot = $1 and guild <> $2", [bot, guild]);
    await this.check("server", owner, bot, tier, row.n, 1, sql, actor);
  }

  async assertCanEnablePublicLink(owner: string, bot: string, sql: Db | Sql = this.options.db, actor?: string) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner, { sql });
    if (tierLimits(tier).publicLinksAllowed) return;
    const detail: TierLimitDetail = {
      resource: "public_link", tier, requiredTier: "pro", limit: 0, current: 0,
      adding: 1, needed: 1, upgradeTier: "pro", upgradeNeeded: 0,
    };
    await this.refuse(detail, owner, bot, sql, actor);
  }

  async assertCanAddSchedule(owner: string, bot: string, currentCount: number, adding = 1, sql: Db | Sql = this.options.db, actor?: string) {
    if (adding > 0 && this.covered(owner)) await this.check("schedule", owner, bot, await this.tierOf(owner, { sql }), currentCount, adding, sql, actor);
  }

  /** Check the final repeating schedules. A manifest can also take over a dynamic schedule's name. */
  async assertManifestSchedules(bot: string, names: readonly string[], sql: Db | Sql = this.options.db, actor?: string) {
    const wanted = [...new Set(names)].filter(name => name !== "core:sweep");
    if (!this.enabled || !wanted.length) return;
    const { rows: [row] } = await sql.query(`select b.owner,
      count(*) filter (where s.source = 'manifest' and s.name = any($2::text[]))::int as staying,
      count(*) filter (where s.source = 'dynamic' and (s.guild is not null or s.name <> all($2::text[])))::int as dynamic
      from app_bots b left join bot_schedules s on s.bot = b.bot and s.name <> 'core:sweep' and s.source in ('manifest', 'dynamic')
      where b.bot = $1 group by b.owner`, [bot, wanted]);
    if (row && wanted.length > row.staying) await this.assertCanAddSchedule(row.owner, bot, row.dynamic + row.staying, wanted.length - row.staying, sql, actor);
  }

  async assertCanAddCustomPages(owner: string, bot: string, nextPaths: readonly string[], existingPaths: ReadonlySet<string>, actor?: string) {
    if (!this.covered(owner)) return;
    const tier = await this.tierOf(owner);
    const { exceeded, current, added } = exceedsCustomPageLimit(nextPaths, existingPaths, tierLimits(tier).maxPagesPerBot);
    if (exceeded) await this.check("page", owner, bot, tier, current, added.length, this.options.db, actor);
  }

  async assertCanInviteCollaborator(owner: string, bot: string, currentCount: number, sql: Db | Sql = this.options.db) {
    if (this.covered(owner)) await this.check("collaborator", owner, bot, await this.tierOf(owner, { sql }), currentCount);
  }
}
