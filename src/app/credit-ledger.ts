/**
 * A person's credit ledger, as the web app's Credits page shows it (GET /api/credits): read from camelRun's end-user
 * credits each time (src/app/credits.ts), never kept here. camel-bots only names things: a bucket's bot, a usage's
 * resource, an entry's kind.
 *
 * - Paid credits: the balance, and its lots (camelRun's `lots` on the end user, soonest-expiring first: the plan's
 *   month before packs), with the soonest expiry said ("300 plan credits expire on Dec 1"). A camelRun without lots
 *   shows the balance alone.
 * - Today: each free pool (camel-builder, each bot, each bot's decisions), what it has used and what is left, and when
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
import type { EndUser, EndUserLedgerEntry } from "@camelai/run";
import { BUILDER_BUCKET, botBucket, guestBucket, decideBucket, type EndUserCredits } from "./credits.ts";
import { CREDIT_MICRO_USD } from "./credit-skus.ts";
import { creditsOfCostUsd } from "../shared/paywall.ts";
import { creditsForecast, type CreditsForecast } from "../shared/credits-forecast.ts";

/** The web app's Credits page: where the Discord DMs that speak of credits send people. */
export const creditsPageUrl = (publicUrl: string) => new URL("/credits", publicUrl).toString();

/** Buckets camelRun reads in one GET /v1/end-users/{id}: camel-builder's, then each bot's, its decisions' and its other servers'. */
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
export interface CreditsToday {
  day: string;
  resetsAt: string;
  balance: number | null;
  pools: Omit<TodayPool, "decide">[];
  pace: number | null;
  forecast: CreditsForecast | null;
  low: boolean;
}
export interface CreditLedgerView {
  balance: number | null;
  lots: Lot[] | null;
  expiring: { credits: number; at: string } | null;
  pools: Pool[];
  today: { day: string; resetsAt: string; pools: TodayPool[] } | null;
  spend: { range: Range; from: string; to: string; truncated: boolean; rows: SpendRow[] } | null;
  days: DayRow[];
  history: { rows: HistoryRow[]; next: number | null };
}

/** Whole credits of free spend (raw micro-USD). */
const freeCredits = (raw: number) => Math.round(creditsOfCostUsd(raw / 1e6) * 100) / 100;
/** Credits of paid spend (charged micro-USD). */
const paidCredits = (charged: number) => Math.round(charged / CREDIT_MICRO_USD * 100) / 100;
const iso = (ms: number) => new Date(ms).toISOString();

const bucketsOf = (bots: { bot: string; guest: boolean }[]) => [BUILDER_BUCKET, ...bots.flatMap(bot => [botBucket(bot.bot), decideBucket(bot.bot), ...(bot.guest ? [guestBucket(bot.bot)] : [])])];

/** Today's free spend includes the amounts held by calls in flight. */
function freeOf(user: EndUser, bucket: string) {
  const day = user.today.buckets.find(entry => entry.bucket === bucket);
  if (!day) return null;
  const left = freeCredits(day.allowanceLeft);
  const total = freeCredits(day.allowance);
  return { freeCredits: total, usedCredits: Math.max(0, Math.round((total - left) * 100) / 100), leftCredits: left, paidCredits: paidCredits(day.paidSpent) };
}

/** What an entry the person's credit moved by is, from the key camel-bots posted it under (src/app/purchases.ts, rewards, referrals, made-with-off). */
export function historyKind(entry: Pick<EndUserLedgerEntry, "kind" | "key" | "metadata">): HistoryKind {
  const kind = entry.kind as string;
  const key = entry.key;
  if (kind === "expiry" || key.startsWith("discord-plan-expire:")) return "expiry";
  if (kind === "spend" || entry.metadata?.spend === true || key.startsWith("made-with:")) return "spend";
  if (key.startsWith("discord-refund")) return "refund";
  if (key.startsWith("discord-plan:")) return "plan";
  if (key.startsWith("discord:")) return "purchase";
  if (key.startsWith("referral")) return "referral";
  if (key.startsWith("reward:")) return "reward";
  if (kind === "refund") return "refund";
  return kind === "adjustment" ? "adjustment" : "grant";
}


/**
 * An entry's own words, as data: camelRun's description when it was posted with one, else the reference camel-bots wrote.
 * Null without either: the web app names it by its kind, in the person's language (docs/localization.md).
 */
function labelOf(entry: EndUserLedgerEntry): string | null {
  const described = (entry as { description?: unknown }).description;
  if (typeof described === "string" && described.trim()) return described;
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
  if (call === "voice" || call === "voice_say" || call === "voice_realtime" || call === "speech") return "voice";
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
  if (bucket.startsWith("bot:") || bucket.startsWith("guest:")) return bucket;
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
    const { rows: bots } = await this.db.query<{ bot: string; name: string | null; guest: boolean }>(
      "select b.bot, d.name, exists(select 1 from bot_public_servers g where g.bot = b.bot) as guest from app_bots b left join discord_bots d on d.bot = b.bot where b.owner = $1 order by b.created_at", [owner]);
    const ids = bots.map(row => row.bot);
    const { rows: agents } = withAgents && ids.length ? await this.db.query<{ agent_id: string }>("select agent_id from bot_agents where bot = any($1)", [ids]) : { rows: [] };
    const decides = new Map(bots.map(row => [decideBucket(row.bot), botBucket(row.bot)]));
    return { bots, agents: new Set(agents.map(row => row.agent_id)), decides };
  }

  /** camelRun takes at most 50 buckets per read. Keep every bot's pools when an owner has more. */
  private async readBuckets(owner: string, buckets: string[]): Promise<EndUser> {
    const pages = [];
    for (let at = 0; at < buckets.length; at += MAX_BUCKETS) pages.push(await this.credits.get(owner, buckets.slice(at, at + MAX_BUCKETS)));
    const first = pages[0]!;
    if (pages.some(page => page.today.day !== first.today.day)) throw new Error("Credit reads crossed midnight");
    return { ...first, today: { ...first.today, buckets: pages.flatMap(page => page.today.buckets) } };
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

  private async readToday(owner: string, now: number): Promise<CreditsToday> {
    const day = iso(now).slice(0, 10);
    const midnight = Date.parse(`${day}T00:00:00Z`);
    const resetsAt = iso(midnight + 86_400_000);
    const from = Math.max(Math.floor((now - 2 * 3_600_000) / 3_600_000) * 3_600_000, midnight);
    const { bots } = await this.owned(owner, false);
    const buckets = bucketsOf(bots);
    const [user, usage] = await Promise.all([
      this.readBuckets(owner, buckets).catch(() => null),
      this.credits.camelRun.endUserUsage(owner, { from, to: now, step: "hour" }).catch(() => null),
    ]);
    // Missing data is unread, never a zero balance or a reassuring forecast.
    if (!user || user.today.day !== day) return { day, resetsAt, balance: null, pools: [], pace: null, forecast: null, low: false };
    const pools: CreditsToday["pools"] = [];
    for (const pool of buckets) {
      if (pool !== BUILDER_BUCKET && !pool.startsWith("bot:") && !pool.startsWith("guest:")) continue;
      const free = freeOf(user, pool);
      if (free) pools.push({ pool, ...free });
    }
    const balance = Math.floor(user.balance / CREDIT_MICRO_USD);
    if (!usage) return { day, resetsAt, balance, pools, pace: null, forecast: null, low: false };
    const paid = usage.rows.reduce((sum, row) => sum + row.paid, 0);
    const pace = paidCredits(paid) / Math.max((now - from) / 3_600_000, 1 / 6);
    const forecast = creditsForecast(balance, pace, midnight + 86_400_000, now);
    return { day, resetsAt, balance, pools, pace, forecast, low: balance > 0 && forecast !== null && !forecast.lastsUntilReset };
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
    const { bots, agents, decides } = await this.owned(owner);
    const pools = new Map<string, Pool>([[BUILDER_BUCKET, { id: BUILDER_BUCKET, kind: "builder", name: "camel-builder", deleted: false }]]);
    const guestNames = new Map(bots.map(bot => [guestBucket(bot.bot), `${bot.name ?? bot.bot} in other servers`]));
    for (const bot of bots) {
      pools.set(botBucket(bot.bot), { id: botBucket(bot.bot), kind: "bot", name: bot.name ?? bot.bot, deleted: false });
      if (bot.guest) pools.set(guestBucket(bot.bot), { id: guestBucket(bot.bot), kind: "bot", name: guestNames.get(guestBucket(bot.bot))!, deleted: false });
    }
    const named = (pool: string) => {
      if (!pools.has(pool)) pools.set(pool, { id: pool, kind: "bot", name: guestNames.get(pool) ?? (pool.startsWith("guest:") ? "A deleted bot in other servers" : "A deleted bot"), deleted: !guestNames.has(pool) });
    };

    const buckets = bucketsOf(bots);
    const [user, days, history, spend] = await Promise.all([
      this.readBuckets(owner, buckets).catch(() => null),
      this.credits.days(owner, { limit: 31 }).catch(() => null),
      this.history(owner, options.before),
      this.spend(owner, range, now, agents, decides).catch(() => null),
    ]);

    // Paid: the balance and its lots (camelRun's, read defensively until the SDK has them).
    const rawLots = (user as (EndUser & { lots?: Array<{ remaining?: number; expiresAt?: number | null; key?: string | null }> }) | null)?.lots;
    const lots = Array.isArray(rawLots) ? rawLots.filter(lot => Number(lot.remaining) > 0).map(lot => ({
      credits: Math.floor(Number(lot.remaining) / CREDIT_MICRO_USD), expiresAt: typeof lot.expiresAt === "number" ? iso(lot.expiresAt) : null,
      plan: typeof lot.key === "string" && lot.key.startsWith("discord-plan:"),
    })) : null;
    const soonest = lots?.filter(lot => lot.expiresAt).sort((a, b) => a.expiresAt!.localeCompare(b.expiresAt!))[0];
    const expiring = soonest ? { credits: lots!.filter(lot => lot.expiresAt === soonest.expiresAt).reduce((sum, lot) => sum + lot.credits, 0), at: soonest.expiresAt! } : null;

    // Today, per pool: the free amount, used (spent and held by calls in flight) and left; and paid spend today.
    let today: CreditLedgerView["today"] = null;
    if (user) {
      const free = (bucket: string) => freeOf(user, bucket);
      const rows: TodayPool[] = [];
      for (const pool of pools.values()) {
        const main = free(pool.id);
        if (!main) continue;
        const bot = pool.id.startsWith("bot:") ? pool.id.slice(4) : null;
        const decide = bot ? free(decideBucket(bot)) : null;
        rows.push({ pool: pool.id, ...main, decide: decide ? { freeCredits: decide.freeCredits, usedCredits: decide.usedCredits, leftCredits: decide.leftCredits } : null });
      }
      const midnight = Date.parse(`${user.today.day}T00:00:00Z`) + 86_400_000;
      today = { day: user.today.day, resetsAt: iso(midnight), pools: rows };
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
    const page = await this.credits.endUsers.ledger(owner, { kind: [...HISTORY_KINDS] as unknown as EndUserLedgerEntry["kind"][], limit: 50, ...(before ? { before } : {}) })
      // A camelRun from before the expiry kind (or spend too) refuses it: the kinds it has.
      .catch(() => this.credits.endUsers.ledger(owner, { kind: ["grant", "refund", "adjustment", "spend"] as unknown as EndUserLedgerEntry["kind"][], limit: 50, ...(before ? { before } : {}) }))
      .catch(() => this.credits.endUsers.ledger(owner, { kind: ["grant", "refund", "adjustment"], limit: 50, ...(before ? { before } : {}) }));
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
    const usage = await this.credits.camelRun.endUserUsage(owner, { from, to, step: range === "day" ? "hour" : "day" });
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
