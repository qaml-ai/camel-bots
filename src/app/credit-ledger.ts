/**
 * A person's credit ledger, as the web app's Credits page shows it (GET /api/credits): read from camelRun's end-user
 * credits each time (src/app/credits.ts), never kept here. camel-bots only names things: a bucket's bot, a usage's
 * resource, an entry's kind.
 *
 * - Paid credits: the balance, and its lots (camelRun's `lots` on the end user, soonest-expiring first: the plan's
 *   month before packs), with the soonest expiry said ("300 plan credits expire on Dec 1"). A camelRun without lots
 *   shows the balance alone.
 * - Today: camel-builder and the shared bots pool, plus each bot's own spend, what it has used and what is left, and when
 *   it comes back (00:00 UTC).
 * - Spend: per pool and resource (agent turns, ctx.ai, images, voice, decisions, camel-builder), per hour over the last
 *   day or per day over the last week, as camelRun sums its usage (GET /v1/end-users/{id}/usage), never one row per
 *   call. And per day for the last 30 days, per
 *   pool, free and paid, from camelRun's day totals.
 * - History: the entries that moved credit one by one (purchases, the plan's months, expiries, refunds, rewards,
 *   referrals, spends, adjustments), newest first and paged, and each day's write-offs (AI past what was left, never
 *   charged) as one line a day.
 *
 * Credits: paid amounts are camelRun's charged micro-USD / CREDIT_MICRO_USD; free amounts (raw cost) read at
 * creditsOfCostUsd, as everywhere else (docs/paid-credits.md, "Credits, not dollars").
 */
import type pg from "pg";
import type { EndUser, EndUserDay, EndUserLedgerEntry } from "@camelai/run";
import { BUILDER_BUCKET, botBucket, decideBucket, type EndUserCredits } from "./credits.ts";
import { isUserAiBucket, MONTHLY_POOL_KEY, PLAN_LOT_KEY, utcMonthStart, utcNextMonthStart, type AllowancePool } from "./local-end-user-credits.ts";
import { lotsOf } from "./camelrun.ts";
import { activeDiscordPlan } from "./discord-plan.ts";
import { CREDIT_MICRO_USD } from "./credit-skus.ts";
import { creditsOfCostUsd } from "../shared/paywall.ts";
import { creditsForecast, botsForecast, lowSoon, paceWindow, type BotsForecast, type CreditsForecast } from "../shared/credits-forecast.ts";

/** The web app's Credits page: where the Discord DMs that speak of credits send people. */
export const creditsPageUrl = (publicUrl: string) => new URL("/credits", publicUrl).toString();

/** Buckets camelRun reads in one GET /v1/end-users/{id}: camel-builder's, then each bot's and its decisions'. */
const MAX_BUCKETS = 50;
const TODAY_CACHE_MS = 30_000;
const TODAY_CACHE_SIZE = 5_000;
const HISTORY_KINDS = ["grant", "refund", "adjustment", "spend", "expiry"] as const;

export type Resource = "agent" | "ai" | "images" | "voice" | "decide" | "builder" | "other";
export type HistoryKind = "purchase" | "plan" | "expiry" | "refund" | "reward" | "referral" | "spend" | "writeoff" | "adjustment" | "grant";
export type Range = "day" | "week";

export interface Lot { credits: number; expiresAt: string | null; plan: boolean }
export interface Pool { id: string; kind: "builder" | "bot"; name: string; deleted: boolean }
export interface TodayPool { pool: string; freeCredits: number; usedCredits: number; leftCredits: number; paidCredits: number; decide: { freeCredits: number; usedCredits: number; leftCredits: number } | null }
export interface SpendRow { at: string; pool: string; resource: Resource; credits: number }
export interface DayRow { day: string; pool: string; freeCredits: number; paidCredits: number }
export interface HistoryRow { id: string; at: string; kind: HistoryKind; credits: number; label: string | null }
interface CreditPeriod {
  day: string;
  resetsAt: string;
  period?: "day" | "month";
  plan?: { credits: number; renewsAt: string | null; endsAt: string | null };
}
export interface CreditsToday extends CreditPeriod {
  balance: number | null;
  pools: Omit<TodayPool, "decide">[];
  botsPool: { freeCredits: number; usedCredits: number; leftCredits: number; heldCredits: number } | null;
  bots: Array<{ bot: string; freeCredits: number; paidCredits: number; usesAi: boolean }>;
  botsForecast: BotsForecast | null;
  pace: number | null;
  forecast: CreditsForecast | null;
  low: boolean;
}
export interface CreditLedgerView {
  balance: number | null;
  lots: Lot[] | null;
  expiring: { credits: number; at: string } | null;
  pools: Pool[];
  today: (CreditPeriod & { pools: TodayPool[] }) | null;
  spend: { range: Range; from: string; to: string; truncated: boolean; rows: SpendRow[] } | null;
  days: DayRow[];
  history: { rows: HistoryRow[]; next: number | null };
}

/** Whole credits of free spend (raw micro-USD). */
const freeCredits = (raw: number) => Math.round(creditsOfCostUsd(raw / 1e6) * 100) / 100;
/** Credits of paid spend (charged micro-USD). */
const paidCredits = (charged: number) => Math.round(charged / CREDIT_MICRO_USD * 100) / 100;
const iso = (ms: number) => new Date(ms).toISOString();

const bucketsOf = (bots: { bot: string }[]) => [BUILDER_BUCKET, ...bots.flatMap(bot => [botBucket(bot.bot), decideBucket(bot.bot)])].slice(0, MAX_BUCKETS);
const drawsFromPool = (bucket: string, monthly: boolean) => monthly ? isUserAiBucket(bucket) : bucket.startsWith("bot:");

/** Sum charged micro-USD before rounding to credits. */
function monthlyPaidByBucket(days: EndUserDay[], monthStart: string) {
  const totals = new Map<string, number>();
  for (const day of days) {
    if (day.day < monthStart) continue;
    for (const { bucket, paidCharged } of day.buckets) totals.set(bucket, (totals.get(bucket) ?? 0) + paidCharged);
  }
  return totals;
}

function freeOf(user: EndUser, bucket: string, monthly: boolean, monthlyPaid?: Map<string, number>) {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  if (!day) return null;
  const left = freeCredits(day.allowanceLeft);
  const total = freeCredits(day.allowance);
  const usedCredits = drawsFromPool(bucket, monthly) ? freeCredits(day.allowanceSpent) : Math.max(0, Math.round((total - left) * 100) / 100);
  return { freeCredits: total, usedCredits, leftCredits: left, paidCredits: paidCredits(monthlyPaid ? monthlyPaid.get(bucket) ?? 0 : day.paidSpent) };
}

/** What an entry the person's credit moved by is, from the key camel-bots posted it under (src/app/purchases.ts, rewards, referrals, made-with-off). */
export function historyKind(entry: Pick<EndUserLedgerEntry, "kind" | "key" | "metadata">): HistoryKind {
  const kind = entry.kind as string;
  const key = entry.key;
  if (kind === "expiry" || key.startsWith("discord-plan-expire:") || key.startsWith("stripe-plan-expire:")) return "expiry";
  if (kind === "spend" || entry.metadata?.spend === true || key.startsWith("made-with:")) return "spend";
  if (key.startsWith("discord-refund") || key.startsWith("stripe-refund")) return "refund";
  if (key.startsWith("discord-plan:") || key.startsWith("stripe-plan:")) return "plan";
  if (key.startsWith("discord:") || key.startsWith("stripe:")) return "purchase";
  if (key.startsWith("referral")) return "referral";
  if (key.startsWith("reward:")) return "reward";
  if (kind === "refund") return "refund";
  return kind === "adjustment" ? "adjustment" : "grant";
}


/**
 * An entry's own words, as data: camelRun's description when it was posted with one, else the reference camel-bots wrote.
 * Null without either: the web app names it by its kind, in the person's language (docs/localization.md). camelRun's
 * expiry of a lot uses the lot's key as its reference ("reward:…", "referral:…"): a key, not words, so it's left out.
 */
function labelOf(entry: EndUserLedgerEntry): string | null {
  const described = (entry as { description?: unknown }).description;
  if (typeof described === "string" && described.trim()) return described;
  if ((entry.kind as string) === "expiry" && entry.reference && entry.reference === entry.metadata?.lot) return null;
  return entry.reference?.trim() || null;
}

/**
 * What a usage entry spent on: decisions by their bucket; images and voice by the call camelRun names; a model call
 * by whose it was (a bot's own agents, else ctx.ai's stateless runs; camel-builder's turns in its bucket).
 */
export function resourceOf(entry: Pick<EndUserLedgerEntry, "bucket" | "metadata">, agents: ReadonlySet<string>): Resource {
  const call = typeof entry.metadata?.call === "string" ? entry.metadata.call : typeof entry.metadata?.kind === "string" ? entry.metadata.kind : "";
  if (entry.bucket?.startsWith("decide:") || call === "decision") return "decide";
  if (call === "image") return "images";
  // voice_v2 and voice_v2_end: the Workers deploy's labels from 2026-11-26 to the settlement fix (since: voice_realtime).
  if (call === "voice" || call === "voice_say" || call === "voice_realtime" || call === "voice_v2" || call === "voice_v2_end" || call === "speech") return "voice";
  if (entry.bucket === BUILDER_BUCKET) return "builder";
  if (call === "response" || call === "compaction" || call === "web_search" || call === "transcription" || call === "") {
    const agent = typeof entry.metadata?.agent === "string" ? entry.metadata.agent : null;
    return agent && agents.has(agent) ? "agent" : "ai";
  }
  return "other";
}


/** The pool a bucket belongs to: camel-builder, a bot (its decisions too), or null for one that isn't the person's to see. */
function poolOf(bucket: string | null | undefined, decides: ReadonlyMap<string, string>): string | null {
  if (!bucket) return null;
  if (bucket === BUILDER_BUCKET) return BUILDER_BUCKET;
  if (bucket.startsWith("bot:")) return bucket;
  if (bucket.startsWith("decide:")) return decides.get(bucket) ?? null;
  return null;
}

export class CreditLedger {
  readonly db: pg.Pool;
  readonly credits: EndUserCredits;
  private readonly todayCache = new Map<string, { until: number; value: Promise<CreditsToday> }>();
  constructor(options: { db: pg.Pool; credits: EndUserCredits }) {
    this.db = options.db;
    this.credits = options.credits;
  }

  /** The person's bots (deleted ones named by what camelRun still has), their agents, and their decisions' buckets. */
  private async owned(owner: string, withAgents = true) {
    const { rows: bots } = await this.db.query<{ bot: string; name: string | null }>(
      "select b.bot, d.name from app_bots b left join discord_bots d on d.bot = b.bot where b.owner = $1 order by b.created_at", [owner]);
    const ids = bots.map(row => row.bot);
    const { rows: agents } = withAgents && ids.length ? await this.db.query<{ agent_id: string }>("select agent_id from bot_agents where bot = any($1)", [ids]) : { rows: [] };
    const decides = new Map(bots.map(row => [decideBucket(row.bot), botBucket(row.bot)]));
    return { bots, agents: new Set(agents.map(row => row.agent_id)), decides };
  }

  /** The rail, menu and low-credit DM share one read per owner for 30 seconds, never across midnight. */
  today(owner: string, now = Date.now(), fresh = false): Promise<CreditsToday> {
    const cached = this.todayCache.get(owner);
    if (!fresh && cached && cached.until > now) return cached.value;
    const midnight = Math.floor(now / 86_400_000) * 86_400_000;
    const entry = { until: Math.min(now + TODAY_CACHE_MS, midnight + 86_400_000), value: this.readToday(owner, now) };
    this.todayCache.delete(owner);
    this.todayCache.set(owner, entry);
    if (this.todayCache.size > TODAY_CACHE_SIZE) this.todayCache.delete(this.todayCache.keys().next().value!);
    void entry.value.catch(() => { if (this.todayCache.get(owner) === entry) this.todayCache.delete(owner); });
    return entry.value;
  }

  private async readPlan(owner: string, user: EndUser, now: number) {
    const lots = lotsOf(user).filter(lot => PLAN_LOT_KEY.test(lot.key ?? ""));
    const credits = Math.floor(lots.reduce((sum, lot) => sum + lot.remaining, 0) / CREDIT_MICRO_USD);
    const plan = await activeDiscordPlan(this.db, owner).catch(() => null);
    const endsAt = plan?.ends_at?.toISOString() ?? null;
    let renewsAt = endsAt ? null : plan?.period_end?.toISOString() ?? null;
    if (!endsAt && !renewsAt) {
      const expiry = await this.credits.local?.planPeriodEnd?.(owner, now).catch(() => null)
        ?? lots.map(lot => lot.expiresAt).filter((end): end is number => end != null && end > now).sort((a, b) => a - b)[0];
      if (expiry != null) renewsAt = iso(expiry);
    }
    return { credits, renewsAt, endsAt };
  }

  private async resetWindow(owner: string, monthly: boolean, now: number, wallet: Promise<EndUser | null>) {
    const user = await wallet.catch(() => null);
    const day = user?.today.day ?? iso(now).slice(0, 10);
    const poolKey = monthly ? MONTHLY_POOL_KEY : "bot:*";
    const shared = (user?.today as { pools?: AllowancePool[] } | undefined)?.pools?.find(pool => pool.key === poolKey);
    const resetMs = monthly ? Date.parse(`${utcNextMonthStart(day)}T00:00:00Z`) : Date.parse(`${day}T00:00:00Z`) + 86_400_000;
    const period: CreditPeriod = { day, resetsAt: iso(resetMs) };
    if (monthly) period.period = "month";
    if (monthly && user && shared?.allowance === 0) {
      period.plan = await this.readPlan(owner, user, now);
      period.resetsAt = period.plan.renewsAt ?? period.plan.endsAt ?? period.resetsAt;
    }
    return { user, shared, period };
  }

  /** A new account sees its welcome credits wherever it first looks: the grant is idempotent, and a failed one never fails the read. */
  private async welcome(owner: string, now: number): Promise<void> {
    await this.credits.ensureWelcomeGrant?.(owner, now).catch(error => console.error(JSON.stringify({ type: "welcome_grant_read_failed", owner, error: (error as Error)?.message?.slice(0, 200) })));
  }

  private async readToday(owner: string, now: number): Promise<CreditsToday> {
    await this.welcome(owner, now);
    const day = iso(now).slice(0, 10);
    const monthly = this.credits.isMonthlyCovered?.(owner) === true;
    const periodStart = monthly ? utcMonthStart(day) : day;
    const { from, hours, step } = paceWindow(now, monthly, Date.parse(periodStart));
    const { bots } = await this.owned(owner, false);
    const buckets = [BUILDER_BUCKET, ...bots.map(bot => botBucket(bot.bot))];
    const [{ user, shared, period }, usage, days, active] = await Promise.all([
      this.resetWindow(owner, monthly, now, this.todayBuckets(owner, buckets, day)),
      this.credits.usage(owner, { from, to: now, step }).catch(() => null),
      monthly ? this.readDays(owner, { from: periodStart }) : null,
      this.db.query<{ bot: string }>(`select distinct s.bot from bot_ai_spend s join app_bots b using(bot)
        where b.owner=$1 and s.day >= $2::date - 6 and s.day <= $2::date and s.usd > 0`, [owner, day]),
    ]);
    // Missing data is unread, never a zero balance or a reassuring forecast.
    if (!user) return { ...period, balance: null, pools: [], botsPool: null, bots: [], botsForecast: null, pace: null, forecast: null, low: false };
    const pools: CreditsToday["pools"] = [];
    const monthlyPaid = days ? monthlyPaidByBucket(days.days, periodStart) : undefined;
    for (const pool of buckets) {
      if (pool !== BUILDER_BUCKET && !pool.startsWith("bot:")) continue;
      const free = freeOf(user, pool, monthly, monthlyPaid);
      if (free) pools.push({ pool, ...free });
    }
    // Read the shared pool once (monthly pool in monthly mode, bot:* pool in daily mode). Never sum buckets.
    const botsPool = shared ? { freeCredits: freeCredits(shared.allowance), usedCredits: freeCredits(shared.allowanceSpent), leftCredits: freeCredits(shared.allowanceLeft), heldCredits: freeCredits(shared.held) } : null;
    const activeBots = new Set(active.rows.map(row => row.bot));
    const botRows = pools.filter(row => row.pool.startsWith("bot:")).map(row => {
      const bot = row.pool.slice(4);
      return { bot, freeCredits: row.usedCredits, paidCredits: row.paidCredits, usesAi: activeBots.has(bot) };
    });
    const common = { ...period, botsPool, bots: botRows };
    const balance = Math.floor(user.balance / CREDIT_MICRO_USD);
    if (!usage) return { ...common, balance, pools, botsForecast: null, pace: null, forecast: null, low: false };
    let paid = 0, poolRaw = 0, otherPaid = 0;
    for (const row of usage.rows) {
      paid += row.paid;
      if (drawsFromPool(row.bucket ?? "", monthly)) poolRaw += row.raw;
      else otherPaid += row.paid;
    }
    const pace = paidCredits(paid) / hours;
    const resetMs = Date.parse(period.resetsAt);
    const forecast = creditsForecast(balance, pace, resetMs, now);
    const poolPace = freeCredits(poolRaw) / hours, otherPaidPace = paidCredits(otherPaid) / hours;
    const prediction = botsPool ? botsForecast(botsPool.leftCredits, Math.max(0, user.available / CREDIT_MICRO_USD), poolPace, otherPaidPace, resetMs, now) : null;
    return { ...common, balance, pools, botsForecast: prediction, pace, forecast, low: lowSoon(balance, forecast, now, monthly) };
  }

  private async readDays(owner: string, options: { from?: string; limit?: number }) {
    try { return await this.credits.days(owner, options); } catch { return null; }
  }

  /** camelRun accepts 50 requested buckets. Include idle bots too, and retain one pool snapshot across batches. */
  private async todayBuckets(owner: string, buckets: string[], day: string): Promise<EndUser | null> {
    const batches: EndUser[] = [];
    for (let offset = 0; offset < buckets.length; offset += MAX_BUCKETS) {
      const user = await this.credits.get(owner, buckets.slice(offset, offset + MAX_BUCKETS));
      if (user.today.day !== day) return null;
      batches.push(user);
    }
    const first = batches[0];
    // Responses can also include spent buckets that were not requested. Count each bucket only once.
    const own = new Map(batches.flatMap(user => user.today.buckets).map(bucket => [bucket.bucket, bucket]));
    return { ...first, today: { ...first.today, buckets: [...own.values()] } };
  }

  /** The newest credit addition, whatever its source. An unread ledger throws so callers can wait. */
  async latestGrantAt(owner: string): Promise<number | null> {
    const page = await this.credits.endUsers.ledger(owner, { kind: ["grant"], limit: 1 });
    return page.entries[0]?.createdAt ?? null;
  }

  /** Everything the Credits page shows. `before`: the history's next page (an entry id); `range`: the spend's window. */
  async view(owner: string, options: { range?: Range; before?: number; now?: number } = {}): Promise<CreditLedgerView> {
    const now = options.now ?? Date.now();
    const range = options.range ?? "day";
    await this.welcome(owner, now);
    const { bots, agents, decides } = await this.owned(owner);
    const pools = new Map<string, Pool>([[BUILDER_BUCKET, { id: BUILDER_BUCKET, kind: "builder", name: "camel-builder", deleted: false }]]);
    for (const bot of bots) pools.set(botBucket(bot.bot), { id: botBucket(bot.bot), kind: "bot", name: bot.name ?? bot.bot, deleted: false });
    const named = (pool: string) => {
      if (!pools.has(pool)) pools.set(pool, { id: pool, kind: "bot", name: "A deleted bot", deleted: true });
    };

    const buckets = bucketsOf(bots);
    const monthly = this.credits.isMonthlyCovered?.(owner) === true;
    const [{ user, period }, days, history, spend] = await Promise.all([
      this.resetWindow(owner, monthly, now, this.credits.get(owner, buckets)),
      this.readDays(owner, { limit: 31 }),
      this.history(owner, options.before),
      this.spend(owner, range, now, agents, decides).catch(() => null),
    ]);

    // Paid: the balance and its lots (camelRun's, read defensively until the SDK has them).
    const rawLots = (user as (EndUser & { lots?: Array<{ remaining?: number; expiresAt?: number | null; key?: string | null }> }) | null)?.lots;
    const lots = Array.isArray(rawLots) ? rawLots.filter(lot => Number(lot.remaining) > 0).map(lot => ({
      credits: Math.floor(Number(lot.remaining) / CREDIT_MICRO_USD), expiresAt: typeof lot.expiresAt === "number" ? iso(lot.expiresAt) : null,
      plan: typeof lot.key === "string" && (lot.key.startsWith("discord-plan:") || lot.key.startsWith("stripe-plan:")),
    })) : null;
    const soonest = lots?.filter(lot => lot.expiresAt).sort((a, b) => a.expiresAt!.localeCompare(b.expiresAt!))[0];
    const expiring = soonest ? { credits: lots!.filter(lot => lot.expiresAt === soonest.expiresAt).reduce((sum, lot) => sum + lot.credits, 0), at: soonest.expiresAt! } : null;

    let today: CreditLedgerView["today"] = null;
    if (user) {
      const monthlyPaid = monthly && days ? monthlyPaidByBucket(days.days, utcMonthStart(user.today.day)) : undefined;
      const rows: TodayPool[] = [];
      for (const pool of pools.values()) {
        const main = freeOf(user, pool.id, monthly, monthlyPaid);
        if (!main) continue;
        const bot = pool.id.startsWith("bot:") ? pool.id.slice(4) : null;
        const decide = bot ? freeOf(user, decideBucket(bot), false) : null;
        rows.push({ pool: pool.id, ...main, decide: decide ? { freeCredits: decide.freeCredits, usedCredits: decide.usedCredits, leftCredits: decide.leftCredits } : null });
      }
      today = { ...period, pools: rows };
    }

    // The last 30 days per pool, and each day's write-offs as a history line (on the first page only: the newest).
    const dayRows: DayRow[] = [];
    const writeoffs: HistoryRow[] = [];
    for (const day of days?.days ?? []) {
      const perPool = new Map<string, DayRow>();
      for (const bucket of day.buckets) {
        const pool = poolOf(bucket.bucket, decides);
        if (!pool) continue;
        named(pool);
        const row = perPool.get(pool) ?? { day: day.day, pool, freeCredits: 0, paidCredits: 0 };
        row.freeCredits = Math.round((row.freeCredits + freeCredits(bucket.freeRaw)) * 100) / 100;
        row.paidCredits = Math.round((row.paidCredits + paidCredits(bucket.paidCharged)) * 100) / 100;
        perPool.set(pool, row);
      }
      dayRows.push(...perPool.values());
      if (day.writtenOff > 0 && options.before === undefined) {
        writeoffs.push({ id: `writeoff:${day.day}`, at: `${day.day}T23:59:59.000Z`, kind: "writeoff", credits: freeCredits(day.writtenOff), label: null });
      }
    }
    for (const row of spend?.rows ?? []) named(row.pool);

    // Write-offs go among the entries by time, within the page's span (older days come with older pages' reads).
    const oldest = history.rows.at(-1)?.at;
    const rows = [...history.rows, ...writeoffs.filter(row => !history.next || !oldest || row.at >= oldest)].sort((a, b) => b.at.localeCompare(a.at));

    return {
      balance: user ? Math.floor(user.balance / CREDIT_MICRO_USD) : null, lots, expiring, pools: [...pools.values()], today, spend,
      days: dayRows, history: { rows, next: history.next },
    };
  }

  /** The entries that moved credit, newest first, a page at a time. */
  private async history(owner: string, before?: number): Promise<{ rows: HistoryRow[]; next: number | null }> {
    const page = await this.credits.endUsers.ledger(owner, { kind: [...HISTORY_KINDS] as unknown as EndUserLedgerEntry["kind"][], limit: 50, ...(before ? { before } : {}) });
    return {
      rows: page.entries.map(entry => {
        const kind = historyKind(entry);
        return { id: String(entry.id), at: iso(entry.createdAt), kind, credits: Math.round(entry.amount / CREDIT_MICRO_USD * 100) / 100, label: labelOf(entry) };
      }),
      next: page.next ?? null,
    };
  }

  /**
   * Spend per hour (the last day) or per day (the last week), per pool and resource: camelRun's usage summed by step,
   * bucket, call and agent (GET /v1/end-users/{id}/usage), whatever the number of calls.
   */
  private async spend(owner: string, range: Range, now: number, agents: ReadonlySet<string>, decides: ReadonlyMap<string, string>): Promise<NonNullable<CreditLedgerView["spend"]>> {
    const step = range === "day" ? 3_600_000 : 86_400_000;
    const to = Math.ceil(now / step) * step;
    const from = to - (range === "day" ? 24 : 7) * step;
    const usage = await this.credits.usage(owner, { from, to, step: range === "day" ? "hour" : "day" });
    const sums = new Map<string, SpendRow>();
    for (const sum of usage.rows) {
      const pool = poolOf(sum.bucket, decides);
      const credits = freeCredits(sum.allowance) + paidCredits(Math.max(0, sum.paid));
      if (!pool || !(credits > 0)) continue;
      const at = iso(sum.at);
      const resource = resourceOf({ bucket: sum.bucket, metadata: { ...(sum.call ? { call: sum.call } : {}), ...(sum.agent ? { agent: sum.agent } : {}) } }, agents);
      const key = `${at}\0${pool}\0${resource}`;
      const row = sums.get(key) ?? { at, pool, resource, credits: 0 };
      row.credits += credits;
      sums.set(key, row);
    }
    const rows = [...sums.values()].map(row => ({ ...row, credits: Math.round(row.credits * 100) / 100 })).sort((a, b) => a.at.localeCompare(b.at) || a.pool.localeCompare(b.pool) || a.resource.localeCompare(b.resource));
    return { range, from: iso(from), to: iso(to), truncated: false, rows };
  }
}
