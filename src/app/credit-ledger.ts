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
 *   day or per day over the last week, summed from camelRun's usage entries (a bounded read: `truncated` when the
 *   window had more than MAX_USAGE_PAGES pages of them), never one row per call. And per day for the last 30 days, per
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
import { BUILDER_BUCKET, botBucket, decideBucket, type EndUserCredits } from "./credits.ts";
import { CREDIT_MICRO_USD } from "./credit-skus.ts";
import { creditsOfCostUsd } from "../shared/paywall.ts";

/** The web app's Credits page: where the Discord DMs that speak of credits send people. */
export const creditsPageUrl = (publicUrl: string) => new URL("/credits", publicUrl).toString();

/** How many pages (200 entries each) of usage one Spend read may take before it stops and says it is partial. */
export const MAX_USAGE_PAGES = 15;
/** Buckets camelRun reads in one GET /v1/end-users/{id}: camel-builder's, then each bot's and its decisions'. */
const MAX_BUCKETS = 50;
const HISTORY_KINDS = ["grant", "refund", "adjustment", "spend", "expiry"] as const;

export type Resource = "agent" | "ai" | "images" | "voice" | "decide" | "builder" | "other";
export type HistoryKind = "purchase" | "plan" | "expiry" | "refund" | "reward" | "referral" | "spend" | "writeoff" | "adjustment" | "grant";
export type Range = "day" | "week";

export interface Lot { credits: number; expiresAt: string | null; plan: boolean }
export interface Pool { id: string; kind: "builder" | "bot"; name: string; deleted: boolean }
export interface TodayPool { pool: string; freeCredits: number; usedCredits: number; leftCredits: number; paidCredits: number; decide: { freeCredits: number; usedCredits: number; leftCredits: number } | null }
export interface SpendRow { at: string; pool: string; resource: Resource; credits: number }
export interface DayRow { day: string; pool: string; freeCredits: number; paidCredits: number }
export interface HistoryRow { id: string; at: string; kind: HistoryKind; credits: number; label: string }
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

const LABELS: Record<HistoryKind, string> = {
  purchase: "Credits bought", plan: "camelBot Plus credits", expiry: "Plan credits expired", refund: "Refunded", reward: "Credits earned",
  referral: "Referral credits", spend: "Spent", writeoff: "AI past your credits, not charged", adjustment: "Adjusted by the camel team", grant: "Credits added",
};

/** The words an entry shows: its description (camelRun's, when posted with one), else the reference camel-bots wrote, else its kind's. */
function labelOf(entry: EndUserLedgerEntry, kind: HistoryKind): string {
  const described = (entry as { description?: unknown }).description;
  if (typeof described === "string" && described.trim()) return described;
  return entry.reference?.trim() || LABELS[kind];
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

/** A usage entry's credits: its free part at the free rate, its paid part as charged. What was written off counts in neither. */
const usageCredits = (entry: EndUserLedgerEntry) => freeCredits(entry.allowance) + paidCredits(Math.max(0, -entry.amount));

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
  constructor(options: { db: pg.Pool; credits: EndUserCredits }) {
    this.db = options.db;
    this.credits = options.credits;
  }

  /** The person's bots (deleted ones named by what camelRun still has), their agents, and their decisions' buckets. */
  private async owned(owner: string) {
    const { rows: bots } = await this.db.query<{ bot: string; name: string | null }>(
      "select b.bot, d.name from app_bots b left join discord_bots d on d.bot = b.bot where b.owner = $1 order by b.created_at", [owner]);
    const ids = bots.map(row => row.bot);
    const { rows: agents } = ids.length ? await this.db.query<{ agent_id: string }>("select agent_id from bot_agents where bot = any($1)", [ids]) : { rows: [] };
    const decides = new Map(bots.map(row => [decideBucket(row.bot), botBucket(row.bot)]));
    return { bots, agents: new Set(agents.map(row => row.agent_id)), decides };
  }

  /** Everything the Credits page shows. `before`: the history's next page (an entry id); `range`: the spend's window. */
  async view(owner: string, options: { range?: Range; before?: number; now?: number } = {}): Promise<CreditLedgerView> {
    const now = options.now ?? Date.now();
    const range = options.range ?? "day";
    const { bots, agents, decides } = await this.owned(owner);
    const pools = new Map<string, Pool>([[BUILDER_BUCKET, { id: BUILDER_BUCKET, kind: "builder", name: "camel-builder", deleted: false }]]);
    for (const bot of bots) pools.set(botBucket(bot.bot), { id: botBucket(bot.bot), kind: "bot", name: bot.name ?? bot.bot, deleted: false });
    const named = (pool: string) => {
      if (!pools.has(pool)) pools.set(pool, { id: pool, kind: "bot", name: "A deleted bot", deleted: true });
    };

    const buckets = [BUILDER_BUCKET, ...bots.flatMap(bot => [botBucket(bot.bot), decideBucket(bot.bot)])].slice(0, MAX_BUCKETS);
    const [user, days, history, spend] = await Promise.all([
      this.credits.get(owner, buckets).catch(() => null),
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
      const bucketDay = (bucket: string) => user.today.buckets.find(entry => entry.bucket === bucket);
      const free = (bucket: string) => {
        const day = bucketDay(bucket);
        if (!day) return null;
        const left = freeCredits(day.allowanceLeft);
        const total = freeCredits(day.allowance);
        return { freeCredits: total, usedCredits: Math.max(0, Math.round((total - left) * 100) / 100), leftCredits: left, paidCredits: paidCredits(day.paidSpent) };
      };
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
        writeoffs.push({ id: `writeoff:${day.day}`, at: `${day.day}T23:59:59.000Z`, kind: "writeoff", credits: freeCredits(day.writtenOff), label: LABELS.writeoff });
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
        return { id: String(entry.id), at: iso(entry.createdAt), kind, credits: Math.round(entry.amount / CREDIT_MICRO_USD * 100) / 100, label: labelOf(entry, kind) };
      }),
      next: page.next ?? null,
    };
  }

  /** Spend per hour (the last day) or per day (the last week), per pool and resource, from camelRun's usage entries. */
  private async spend(owner: string, range: Range, now: number, agents: ReadonlySet<string>, decides: ReadonlyMap<string, string>): Promise<NonNullable<CreditLedgerView["spend"]>> {
    const step = range === "day" ? 3_600_000 : 86_400_000;
    const to = Math.ceil(now / step) * step;
    const from = to - (range === "day" ? 24 : 7) * step;
    const sums = new Map<string, SpendRow>();
    let before: number | undefined;
    let truncated = false;
    for (let page = 0; ; page++) {
      if (page >= MAX_USAGE_PAGES) { truncated = true; break; }
      const read = await this.credits.endUsers.ledger(owner, { kind: ["usage"], from, to: now, limit: 200, ...(before ? { before } : {}) });
      for (const entry of read.entries) {
        const pool = poolOf(entry.bucket, decides);
        const credits = usageCredits(entry);
        if (!pool || !(credits > 0)) continue;
        const at = iso(Math.floor(entry.createdAt / step) * step);
        const resource = resourceOf(entry, agents);
        const key = `${at}\0${pool}\0${resource}`;
        const row = sums.get(key) ?? { at, pool, resource, credits: 0 };
        row.credits += credits;
        sums.set(key, row);
      }
      if (!read.next) break;
      before = read.next;
    }
    const rows = [...sums.values()].map(row => ({ ...row, credits: Math.round(row.credits * 100) / 100 })).sort((a, b) => a.at.localeCompare(b.at) || a.pool.localeCompare(b.pool) || a.resource.localeCompare(b.resource));
    return { range, from: iso(from), to: iso(to), truncated, rows };
  }
}
