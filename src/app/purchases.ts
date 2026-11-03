/**
 * Paid credits (docs/paid-credits.md): Discord's entitlements and subscriptions to our SKUs turned into camelRun grants,
 * refunds and adjustments (src/app/credits.ts), and the PaidCredits the rest of the app sees (a wallet, a spend). Our
 * records are migrations/134_paid_credits.sql's tables; camelRun keeps the balances.
 *
 * How a purchase gets here. Discord sends ENTITLEMENT_* and SUBSCRIPTION_* on the shared app's shard 0 only, which a
 * gateway node holds (production's camel-bots-gateway service; while a deploy overlaps, two tasks may hold it). The
 * gateway hands each event to `receive`, which writes it to credit_events, once (two connections' copies are one row),
 * and does nothing more there: a grant never holds up the gateway's dispatches or a drain, and an event received is
 * never lost with the task. Whichever node holds the `ops:purchases` lease handles the events: at once when it is the
 * node that received one, else at its next tick (3 s; the others try for the lease every 30 s, and take it over within
 * the ownership heartbeat's 30 s when its holder dies). Every node is a full node with the same camelRun key
 * (infra/terraform/ecs.tf), so any may hold it. A failed event is tried again with backoff. Every grant, refund and
 * adjustment has its own key in camelRun, and what is taken away is decided in our records before camelRun is asked,
 * so handling an event twice (or the reconciler after it) changes nothing.
 *
 * Every few minutes the lease holder reconciles with Discord's own lists: our SKUs' entitlements (packs of the last
 * month, since Discord never refunds a pack; plans all) and, for a live plan whose month is over, its subscription. A
 * pack granted and not consumed, or a plan month not granted, is done then. The gateway path is for speed; the
 * reconciler is what makes it right.
 *
 * Before anything is granted, the lease holder checks that GET /applications/{app}/skus lists each CREDIT_SKUS id with
 * its type (3, consumable, for a pack; 5, subscription, for the plan, not the type-6 group beside it). A product whose
 * id is wrong is held (its events wait; the reconciler skips it) and said loudly (credit_skus_wrong) rather than granted
 * at the wrong amount.
 */
import { createHash } from "node:crypto";
import { CREDIT_OFFERS } from "../shared/paywall.ts";
import type { Db } from "../db.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { Claim, Ownership } from "../storage/ownership.ts";
import { clip, opsEvent } from "../ops/events.ts";
import { TEAM_SQL } from "../ops/queries.ts";
import type { EndUser } from "@camelai/run";
import type { EndUserCredits } from "./credits.ts";
import { CamelRunError, lotsOf } from "./camelrun.ts";
import { CREDIT_MICRO_USD, CREDIT_PRODUCTS, PRODUCT_CREDITS, creditsOf, microOfCredits, signedCreditsOf, type CreditProduct, type CreditSkus, type PaidCredits, type Wallet } from "./credit-skus.ts";

/** Discord's entitlement, the fields read here. Type 4 is an Application Test Mode purchase. */
export interface Entitlement {
  id: string; sku_id: string; application_id?: string; user_id?: string; type: number; deleted?: boolean;
  starts_at?: string | null; ends_at?: string | null; consumed?: boolean; subscription_id?: string;
}

/** Discord's subscription, the fields read here. Status ACTIVE 0, INACTIVE 1, ENDING 2 (cancelled, paid to the period's end). */
export interface Subscription {
  id: string; user_id: string; sku_ids: string[]; entitlement_ids?: string[]; current_period_start: string; current_period_end?: string; status: number;
}

/** The gateway events that are purchases (shard 0 only). */
export const PURCHASE_EVENTS: readonly string[] = ["ENTITLEMENT_CREATE", "ENTITLEMENT_UPDATE", "ENTITLEMENT_DELETE", "SUBSCRIPTION_CREATE", "SUBSCRIPTION_UPDATE", "SUBSCRIPTION_DELETE"];
/** Discord's entitlement type for Application Test Mode purchases: granted like any, recorded as tests. */
export const TEST_MODE = 4;
/**
 * A subscription's status once it no longer pays for its period. Discord's statuses are ACTIVE 0, INACTIVE 1, ENDING 2
 * (ENDING: cancelled, still paid to its period's end); its docs had 1 and 2 swapped until their changelog fixed them.
 */
const INACTIVE = 1;
/** A subscription cancelled and paid to its period's end: it doesn't renew. */
const ENDING = 2;
/** The SKU type each product must have in Discord: consumable for packs, subscription for the plan. */
export const SKU_TYPE: Readonly<Record<CreditProduct, number>> = Object.freeze({ pack500: 3, pack1000: 3, pack2500: 3, plan: 5 });
/** What each sells at in Discord, in USD (docs/paid-credits.md): the ops tool's gross. */
export const LIST_PRICE_USD: Readonly<Record<CreditProduct, number>> = Object.freeze(Object.fromEntries(CREDIT_PRODUCTS.map(product => [product, CREDIT_OFFERS[product].priceUsd])) as Record<CreditProduct, number>);
export const PURCHASES_ACTOR = "ops:purchases";
/** How often a node that doesn't hold the lease tries for it. */
const LEASE_TRY_MS = 30_000;
/** How many times an event that keeps failing is tried (about 4 hours at the backoff's 10 minutes) before it is given up, loudly. */
const EVENT_TRIES = 30;
/** Discord's epoch, for an entitlement id from a time (the reconciler's window). */
const DISCORD_EPOCH = 1_420_070_400_000n;
const DAY_MS = 24 * 3600_000;

export interface PurchasesOptions {
  db: Db;
  ownership: Ownership;
  /** The shared app's REST client (its bot token reads and consumes its entitlements). */
  rest: DiscordRest;
  credits: EndUserCredits;
  skus: CreditSkus;
  /** The shared camel app's id. */
  applicationId: string;
  node: string;
  /** How often the lease holder handles events and due work (3 s). */
  tickMs?: number;
  /** How often it reconciles with Discord's lists (5 minutes). */
  reconcileMs?: number;
  /** How far back the reconciler lists packs, in days (31). */
  packWindowDays?: number;
}

/** A credit_purchases row, as read. */
interface PurchaseRow {
  entitlement: string; owner: string; sku: string; product: CreditProduct; type: number; test: boolean; subscription: string | null;
  starts_at: Date | null; ends_at: Date | null; deleted: boolean; credits: number | null; granted_at: Date | null; consumed_at: Date | null;
  consume_tries: number; ended_at: Date | null; clawback: string | null; clawed_back_at: Date | null;
}

/** A credit_plan_months row, as read. */
interface MonthRow {
  subscription: string; period_start: Date; owner: string; entitlement: string | null; test: boolean; period_end: Date | null; credits: number;
  granted_at: Date | null; expired: string | null; expired_at: Date | null; paid_before: string;
  /** Its credits are a camelRun lot that expires at the period's end (granted with expiresAt, or marked): camelRun expires them, not us. */
  lot: boolean;
}

/** A product whose SKU id Discord doesn't list with its type: its purchases wait (checkSkus). */
class Held extends Error {
  constructor(product: CreditProduct) { super(`${product}'s SKU is not confirmed in Discord (credit_skus_wrong): its purchases wait`); this.name = "Held"; }
}

const utcDay = (at: Date | number) => new Date(at).toISOString().slice(0, 10);
/** A plan month's grant key in camelRun, which is its lot's too. */
const monthKey = (month: Pick<MonthRow, "subscription" | "period_start">) => `discord-plan:${month.subscription}:${month.period_start.toISOString()}`;
const iso = (value: string | Date | null | undefined) => {
  if (!value) return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};
const live = (row: PurchaseRow, now = Date.now()) => !row.deleted && (!row.ends_at || row.ends_at.getTime() > now);
const ended = (row: PurchaseRow, now = Date.now()) => !row.deleted && !!row.ends_at && row.ends_at.getTime() <= now;
/** An entitlement id for a time: Discord lists the ones after it. */
export const snowflakeAt = (ms: number) => String((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n);

/** Paid credits on a node (CREDIT_SKUS set): purchases into credit, and the wallet and spends the app asks for. */
export class Purchases implements PaidCredits {
  readonly skus: CreditSkus;
  readonly applicationId: string;
  private readonly options: PurchasesOptions;
  private claim?: Claim;
  private running?: Promise<{ events: number } | undefined>;
  private timer?: NodeJS.Timeout;
  private reconciledAt = 0;
  /** Told a person's plan started a month or ended (refunded too), so what follows the plan (src/app/made-with-off.ts) needn't wait. */
  onPlan?: (owner: string) => void;
  private triedAt = 0;
  /** Products whose SKU Discord lists with the right type (checkSkus); the others are held. */
  private readonly confirmed = new Set<CreditProduct>();
  /** Stopped (a drain): no round starts, an event received included; the one under way finishes (settled). */
  private stopped = false;

  constructor(options: PurchasesOptions) {
    this.options = options;
    this.skus = options.skus;
    this.applicationId = options.applicationId;
  }

  start() {
    this.stopped = false;
    this.timer ??= setInterval(() => void this.run(), this.options.tickMs ?? 3_000);
    this.timer.unref();
    void this.run();
  }

  stop() { this.stopped = true; clearInterval(this.timer); this.timer = undefined; }

  /** Once the round under way (if any) is over: a drain waits for it. */
  async settled(): Promise<void> { await this.running; }

  /**
   * A gateway's purchase event, written to credit_events once; then handled on this node if it holds (or can take) the
   * lease, else by the node that does at its next tick. False: not a purchase event, or a copy already written.
   */
  async receive(type: string, data: unknown): Promise<boolean> {
    if (!PURCHASE_EVENTS.includes(type) || !data || typeof data !== "object") return false;
    const id = String((data as { id?: unknown }).id ?? "");
    const key = `${type}:${id}:${createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24)}`;
    const { rowCount } = await this.options.db.query("insert into credit_events (key, type, data, node) values ($1, $2, $3, $4) on conflict (key) do nothing",
      [key, type, JSON.stringify(data), this.options.node]);
    if (!rowCount) return false;
    console.log(JSON.stringify({ type: "purchase_event", event: type, id }));
    void this.run();
    return true;
  }

  /** One round, if this node holds (or can take) the lease; undefined when another node does, it failed, or it's stopped. */
  run(): Promise<{ events: number } | undefined> {
    if (this.stopped) return this.running ?? Promise.resolve(undefined);
    return this.running ??= this.round().catch(error => {
      console.error(JSON.stringify({ type: "purchases_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.running = undefined; });
  }

  private async round(): Promise<{ events: number } | undefined> {
    const { ownership } = this.options;
    if (!this.claim || !ownership.holds(this.claim)) {
      if (Date.now() - this.triedAt < LEASE_TRY_MS) return undefined;
      this.triedAt = Date.now();
      const taken = await ownership.acquire(PURCHASES_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
      // A node newly holding it reconciles at once: the one before may have died part way.
      this.reconciledAt = 0;
    }
    const reconcile = Date.now() - this.reconciledAt >= (this.options.reconcileMs ?? 5 * 60_000);
    if (this.confirmed.size < CREDIT_PRODUCTS.length && (reconcile || this.reconciledAt === 0)) await this.checkSkus();
    const events = await this.handleEvents();
    await this.consumeDue();
    await this.endDue();
    if (reconcile) {
      this.reconciledAt = Date.now();
      await this.reconcile();
    }
    return { events };
  }

  /**
   * Which products' SKU ids Discord lists with their type (SKU_TYPE): those are handled; any other is held and said
   * loudly. Asked until every product is confirmed: a failed read leaves them held until it answers.
   */
  async checkSkus(): Promise<void> {
    const { rest, db, node } = this.options;
    let listed: Array<{ id: string; type: number; name?: string }>;
    try {
      listed = await rest.get(`/applications/${this.applicationId}/skus`);
    } catch (error) {
      console.error(JSON.stringify({ type: "credit_skus_unread", error: clip(error) }));
      return;
    }
    const wrong: Array<{ product: CreditProduct; sku: string; type: number | null; want: number }> = [];
    for (const product of CREDIT_PRODUCTS) {
      const sku = listed.find(entry => entry.id === this.skus.sku[product]);
      if (sku?.type === SKU_TYPE[product]) this.confirmed.add(product);
      else wrong.push({ product, sku: this.skus.sku[product], type: sku?.type ?? null, want: SKU_TYPE[product] });
    }
    if (!wrong.length) return void console.log(JSON.stringify({ type: "credit_skus_checked", skus: this.skus.sku }));
    console.error(JSON.stringify({ type: "credit_skus_wrong", wrong, held: wrong.map(entry => entry.product),
      reason: "CREDIT_SKUS names an id Discord doesn't list with that product's type (3: a pack, 5: the plan): its purchases are not granted until it is fixed" }));
    await opsEvent(db, "credit_skus_wrong", null, { wrong }, node);
  }

  private hold(product: CreditProduct) {
    if (!this.confirmed.has(product)) throw new Held(product);
  }

  /**
   * Events due, oldest first: each handled, or tried again later (5 s, doubling to 10 minutes; a held product's in a
   * minute, not counted as a try). One that failed EVENT_TRIES times is given up (done, its error kept) and said loudly
   * (purchase_event_abandoned): the reconciler still grants what Discord lists.
   */
  private async handleEvents(): Promise<number> {
    const { db, node } = this.options;
    const { rows } = await db.query("select id, type, data, tries from credit_events where done_at is null and next_at <= now() order by id limit 50");
    for (const row of rows) {
      try {
        await this.handle(row.type, row.data);
        await db.query("update credit_events set done_at = now(), error = null where id = $1", [row.id]);
      } catch (error) {
        const held = error instanceof Held;
        const tries = row.tries + (held ? 0 : 1);
        if (tries >= EVENT_TRIES) {
          await db.query("update credit_events set tries = $2, done_at = now(), error = $3 where id = $1", [row.id, tries, `given up after ${tries} tries: ${clip(error)}`]);
          console.error(JSON.stringify({ type: "purchase_event_abandoned", event: row.type, id: row.data?.id ?? null, tries, error: clip(error) }));
          await opsEvent(db, "purchase_event_abandoned", null, { event: row.type, id: row.data?.id ?? null, tries, error: clip(error) }, node);
          continue;
        }
        const waitS = held ? 60 : Math.min(600, 5 * 2 ** row.tries);
        await db.query("update credit_events set tries = $2, next_at = now() + make_interval(secs => $3), error = $4 where id = $1", [row.id, tries, waitS, clip(error)]);
        console.error(JSON.stringify({ type: "purchase_event_failed", event: row.type, id: row.data?.id ?? null, tries, retryInS: waitS, error: clip(error) }));
      }
    }
    return rows.length;
  }

  /** One event: an entitlement (deleted, for ENTITLEMENT_DELETE) or a subscription. */
  async handle(type: string, data: any): Promise<void> {
    if (type.startsWith("ENTITLEMENT_")) return this.entitlement(type === "ENTITLEMENT_DELETE" ? { ...data, deleted: true } : data);
    if (type.startsWith("SUBSCRIPTION_")) return this.subscription(data);
  }

  /**
   * An entitlement as Discord has it now: recorded, then a pack granted and consumed, a plan's month granted when one is
   * due (read from its subscription), a plan whose end passed ended, and a deleted one (a refund) taken back. Not ours
   * (another SKU, app, or no user): nothing.
   */
  async entitlement(e: Entitlement): Promise<void> {
    const product = this.skus.product.get(e?.sku_id);
    if (!product || !e.id || !e.user_id || (e.application_id && e.application_id !== this.applicationId)) return;
    this.hold(product);
    const row = await this.record(e, product);
    if (row.deleted) return this.clawback(row);
    if (product !== "plan") {
      await this.grantPack(row);
      return this.consume(row);
    }
    if (ended(row)) return this.endPlan(row);
    if (await this.monthDue(row)) for (const subscription of await this.subscriptions(row.owner)) await this.subscription(subscription);
  }

  /** Write what Discord says of an entitlement (deleted stays deleted; a subscription once known is kept); the row. */
  private async record(e: Entitlement, product: CreditProduct): Promise<PurchaseRow> {
    const { rows: [row] } = await this.options.db.query(`
      insert into credit_purchases (entitlement, owner, sku, product, type, test, subscription, starts_at, ends_at, deleted, deleted_at, consumed_at)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $10 then now() end, case when $11 then now() end)
      on conflict (entitlement) do update set
        starts_at = coalesce(excluded.starts_at, credit_purchases.starts_at), ends_at = excluded.ends_at,
        subscription = coalesce(credit_purchases.subscription, excluded.subscription),
        deleted = credit_purchases.deleted or excluded.deleted, deleted_at = coalesce(credit_purchases.deleted_at, excluded.deleted_at),
        consumed_at = coalesce(credit_purchases.consumed_at, excluded.consumed_at)
      returning *`,
    [e.id, e.user_id, e.sku_id, product, e.type, e.type === TEST_MODE, e.subscription_id ?? null, iso(e.starts_at), iso(e.ends_at), e.deleted === true, e.consumed === true]);
    return row;
  }

  /** A pack's credits, once (key `discord:<entitlement>`). */
  private async grantPack(row: PurchaseRow): Promise<void> {
    if (row.granted_at) return;
    const credits = PRODUCT_CREDITS[row.product];
    await this.options.credits.grant(row.owner, {
      amount: microOfCredits(credits), key: `discord:${row.entitlement}`, reference: `${credits} credits bought in Discord${row.test ? " (test)" : ""}`,
      metadata: { entitlement: row.entitlement, sku: row.sku, product: row.product, test: row.test },
    });
    await this.options.db.query("update credit_purchases set granted_at = now(), credits = $2 where entitlement = $1 and granted_at is null", [row.entitlement, credits]);
    row.granted_at = new Date();
    console.log(JSON.stringify({ type: "purchase_granted", owner: row.owner, entitlement: row.entitlement, product: row.product, credits, test: row.test }));
  }

  /**
   * A granted pack consumed in Discord (204), so the person can buy it again. A failure is tried again from
   * consume_after (30 s, doubling to 30 minutes): the REST client doesn't retry a POST's 5xx.
   */
  private async consume(row: PurchaseRow): Promise<void> {
    if (row.consumed_at || !row.granted_at || row.deleted || row.product === "plan") return;
    const { db, rest } = this.options;
    try {
      await rest.post(`/applications/${this.applicationId}/entitlements/${row.entitlement}/consume`);
      await db.query("update credit_purchases set consumed_at = now(), consume_error = null where entitlement = $1", [row.entitlement]);
      row.consumed_at = new Date();
    } catch (error) {
      const tries = row.consume_tries + 1;
      const waitS = Math.min(1800, 30 * 2 ** (tries - 1));
      await db.query("update credit_purchases set consume_tries = $2, consume_after = now() + make_interval(secs => $3), consume_error = $4 where entitlement = $1", [row.entitlement, tries, waitS, clip(error)]);
      console.error(JSON.stringify({ type: "purchase_consume_failed", entitlement: row.entitlement, tries, retryInS: waitS, error: clip(error) }));
    }
  }

  /** Packs granted and not consumed whose next try is due. */
  private async consumeDue(): Promise<void> {
    const { rows } = await this.options.db.query(`
      select * from credit_purchases where granted_at is not null and consumed_at is null and not deleted and product <> 'plan'
        and (consume_after is null or consume_after <= now()) order by granted_at limit 20`);
    for (const row of rows as PurchaseRow[]) if (this.confirmed.has(row.product)) await this.consume(row);
  }

  /** Plans whose end passed, ended (the reconciler would see them too; this needs no Discord read). */
  private async endDue(): Promise<void> {
    if (!this.confirmed.has("plan")) return;
    const { rows } = await this.options.db.query("select * from credit_purchases where product = 'plan' and ended_at is null and not deleted and ends_at <= now() order by ends_at limit 20");
    for (const row of rows as PurchaseRow[]) {
      await this.endPlan(row).catch(error => console.error(JSON.stringify({ type: "plan_end_failed", entitlement: row.entitlement, error: clip(error) })));
    }
  }

  /** Whether a live plan may have a month to grant: none granted yet, or its latest month's period is over. */
  private async monthDue(row: PurchaseRow): Promise<boolean> {
    const { rows: [latest] } = await this.options.db.query(`
      select period_end from credit_plan_months where (entitlement = $1 or subscription = $2) and granted_at is not null order by period_start desc limit 1`,
    [row.entitlement, row.subscription]);
    return !latest?.period_end || (latest.period_end as Date).getTime() <= Date.now();
  }

  /** A person's subscriptions to the plan, as Discord has them now. */
  private subscriptions(owner: string): Promise<Subscription[]> {
    return this.options.rest.get<Subscription[]>(`/skus/${this.skus.sku.plan}/subscriptions`, { query: { user_id: owner } });
  }

  /**
   * A plan subscription now: its status and period's end kept (credit_subscriptions: the wallet says an ending plan
   * doesn't renew), its entitlements linked to it, and its period's month granted when one of them is live and it pays
   * for the period (not inactive). Discord sends no entitlement event when a plan renews: this is how a month after the
   * first comes.
   */
  async subscription(s: Subscription): Promise<void> {
    if (!s?.id || !s.user_id || !Array.isArray(s.sku_ids) || !s.sku_ids.includes(this.skus.sku.plan)) return;
    this.hold("plan");
    const { db } = this.options;
    await db.query(`
      insert into credit_subscriptions (subscription, owner, status, period_end) values ($1, $2, $3, $4)
      on conflict (subscription) do update set owner = excluded.owner, status = coalesce(excluded.status, credit_subscriptions.status),
        period_end = coalesce(excluded.period_end, credit_subscriptions.period_end), updated_at = now()`,
    [s.id, s.user_id, Number.isInteger(s.status) ? s.status : null, iso(s.current_period_end)]);
    const ids = Array.isArray(s.entitlement_ids) ? s.entitlement_ids.map(String) : [];
    if (ids.length) await db.query("update credit_purchases set subscription = $1 where entitlement = any($2) and subscription is null", [s.id, ids]);
    const start = iso(s.current_period_start);
    if (s.status === INACTIVE || !start) return;
    const { rows } = await db.query("select * from credit_purchases where product = 'plan' and (entitlement = any($1) or subscription = $2)", [ids, s.id]);
    const known = rows as PurchaseRow[];
    // One Discord sent us no event for yet (a SUBSCRIPTION_CREATE before its ENTITLEMENT_CREATE): read it.
    for (const id of ids.filter(id => !known.some(row => row.entitlement === id))) {
      const e = await this.options.rest.get<Entitlement>(`/applications/${this.applicationId}/entitlements/${id}`).catch(error => {
        if (error instanceof DiscordApiError && error.status === 404) return null;
        throw error;
      });
      if (e && this.skus.product.get(e.sku_id) === "plan" && e.user_id) known.push(await this.record(e, "plan"));
    }
    const entitlement = known.find(row => live(row));
    if (!entitlement) return;
    await this.grantMonth(s, entitlement, start, iso(s.current_period_end));
  }

  /**
   * A plan month's 1,250 credits (key `discord-plan:<subscription>:<period start>`), once: a camelRun lot that expires at
   * the period's end (`expiresAt`), spent before packs' credits by every bucket, and taken away by camelRun then (an
   * `expiry` entry). A month whose end isn't known, or has passed, is a plain grant as before (`lot` false): what is left
   * of it is worked out and taken away here (expireMonth). Earlier months not yet ended go first. The person's paid spend
   * so far on the grant's UTC day (camelRun's `today.paidSpent`, read just before) is kept with it (`paid_before`), for
   * such a month's leftover.
   */
  private async grantMonth(s: Subscription, entitlement: PurchaseRow, start: string, end: string | null): Promise<void> {
    const { db, credits } = this.options;
    const { rows: [month] } = await db.query("select * from credit_plan_months where subscription = $1 and period_start = $2", [s.id, start]);
    if (month?.granted_at) {
      if (end && month.period_end?.toISOString() !== end) await db.query("update credit_plan_months set period_end = $3 where subscription = $1 and period_start = $2", [s.id, start, end]);
      return;
    }
    const { rows: open } = await db.query(`
      select * from credit_plan_months where owner = $1 and granted_at is not null and expired_at is null and not (subscription = $2 and period_start = $3)`,
    [s.user_id, s.id, start]);
    for (const earlier of open as MonthRow[]) await this.expireMonth(earlier);
    const amount = PRODUCT_CREDITS.plan;
    await db.query(`
      insert into credit_plan_months (subscription, period_start, owner, entitlement, test, period_end, credits) values ($1, $2, $3, $4, $5, $6, $7)
      on conflict (subscription, period_start) do update set period_end = coalesce(excluded.period_end, credit_plan_months.period_end)`,
    [s.id, start, s.user_id, entitlement.entitlement, entitlement.test, end, amount]);
    const { today } = await credits.get(s.user_id);
    // A lot only while its end is ahead (and within camelRun's 400 days): a grant can't expire in the past.
    const endsAt = end ? Date.parse(end) : NaN;
    const lot = Number.isFinite(endsAt) && endsAt > Date.now() + 60_000 && endsAt < Date.now() + 400 * DAY_MS;
    await credits.grant(s.user_id, {
      amount: microOfCredits(amount), key: `discord-plan:${s.id}:${start}`, reference: `camelBot Plus: ${amount} credits for the month from ${start.slice(0, 10)}${entitlement.test ? " (test)" : ""}`,
      description: `camelBot Plus: ${amount} credits for the month`, ...(lot ? { expiresAt: endsAt } : {}),
      metadata: { subscription: s.id, entitlement: entitlement.entitlement, periodStart: start, test: entitlement.test },
    });
    // That day's spend before it, only if the grant is on the same UTC day (a read just before midnight: none of it).
    await db.query(`
      update credit_plan_months set granted_at = now(), lot = $5, paid_before = case when to_char((now() at time zone 'utc')::date, 'YYYY-MM-DD') = $3 then $4::bigint else 0 end
      where subscription = $1 and period_start = $2 and granted_at is null`, [s.id, start, today.day, Math.max(0, Math.round(today.paidSpent)), lot]);
    console.log(JSON.stringify({ type: "plan_month_granted", owner: s.user_id, subscription: s.id, periodStart: start, credits: amount, test: entitlement.test }));
    this.onPlan?.(s.user_id);
  }

  /**
   * What is left of a plan month, in camelRun's units: its grant less the paid spend since it (plan credits are spent
   * first; camelRun's per-day `paidCharged` from its UTC day, less what that day spent before the grant) and the credits
   * spent since on other things (`spend`), never below 0 nor above the balance calls in flight don't hold.
   */
  private leftover(month: MonthRow, user?: EndUser): Promise<number> {
    return monthLeftover(this.options.db, this.options.credits, month, user);
  }

  /**
   * What is left of a plan month taken away (an adjustment, key `discord-plan-expire:<subscription>:<period start>`):
   * the amount decided once, in our records, before camelRun is asked, so a retry or another node asks the same.
   */
  private async expireMonth(month: MonthRow): Promise<void> {
    const { db, credits } = this.options;
    const start = month.period_start.toISOString();
    // A lot: camelRun takes what is left of it away at its end, itself.
    if (month.lot) {
      await db.query("update credit_plan_months set expired_at = now() where subscription = $1 and period_start = $2 and expired_at is null", [month.subscription, start]);
      return;
    }
    let amount = month.expired === null ? null : Number(month.expired);
    if (amount === null) {
      const left = await this.leftover(month);
      await db.query("update credit_plan_months set expired = $3 where subscription = $1 and period_start = $2 and expired is null", [month.subscription, start, left]);
      const { rows: [decided] } = await db.query("select expired from credit_plan_months where subscription = $1 and period_start = $2", [month.subscription, start]);
      amount = Number(decided.expired);
    }
    if (amount > 0) {
      await credits.adjust(month.owner, {
        amount: -amount, key: `discord-plan-expire:${month.subscription}:${start}`, reference: `camelBot Plus: what was left of the month from ${start.slice(0, 10)}`,
        metadata: { subscription: month.subscription, periodStart: start, test: month.test },
      });
    }
    await db.query("update credit_plan_months set expired_at = now() where subscription = $1 and period_start = $2 and expired_at is null", [month.subscription, start]);
    console.log(JSON.stringify({ type: "plan_month_expired", owner: month.owner, subscription: month.subscription, periodStart: start, credits: amount / CREDIT_MICRO_USD }));
  }

  /** A plan that ended (its entitlement's ends_at passed): what is left of its last month taken away, once. */
  private async endPlan(row: PurchaseRow): Promise<void> {
    if (row.ended_at) return;
    this.hold("plan");
    const { db } = this.options;
    // Its months by subscription; before Discord said which, the person's months from before the end (a later plan's are after it).
    const { rows } = row.subscription
      ? await db.query("select * from credit_plan_months where subscription = $1 and granted_at is not null and expired_at is null", [row.subscription])
      : await db.query("select * from credit_plan_months where owner = $1 and granted_at is not null and expired_at is null and period_start < $2", [row.owner, row.ends_at]);
    for (const month of rows as MonthRow[]) await this.expireMonth(month);
    await db.query("update credit_purchases set ended_at = now() where entitlement = $1 and ended_at is null", [row.entitlement]);
    console.log(JSON.stringify({ type: "plan_ended", owner: row.owner, entitlement: row.entitlement, months: rows.length, test: row.test }));
    this.onPlan?.(row.owner);
  }

  /**
   * A refund (Discord deleted the entitlement): what was granted for it taken back (key `discord-refund:<entitlement>`),
   * a pack's credits or a plan's months not yet ended, at most what camelRun lets a refund take (the balance calls in
   * flight don't hold). What it couldn't take (spent already) is owed: recorded (`unrecovered`), logged, and taken with a
   * negative adjustment (key `discord-refund-debt:<entitlement>`; camelRun checks no balance for one), so the balance
   * goes below zero and the person's next purchase repays it first. A pack never granted takes nothing.
   */
  private async clawback(row: PurchaseRow): Promise<void> {
    if (row.clawed_back_at) return;
    const { db, credits } = this.options;
    let months: MonthRow[] = [];
    let total = 0;
    if (row.product === "plan") {
      const { rows } = row.subscription
        ? await db.query("select * from credit_plan_months where subscription = $1 and granted_at is not null and expired_at is null", [row.subscription])
        : await db.query("select * from credit_plan_months where owner = $1 and entitlement = $2 and granted_at is not null and expired_at is null", [row.owner, row.entitlement]);
      months = rows;
      total = months.reduce((sum, month) => sum + microOfCredits(month.credits), 0);
    } else if (row.granted_at) total = microOfCredits(row.credits ?? PRODUCT_CREDITS[row.product]);
    // What to take, and what is owed, decided before camelRun is asked: a retry, or another node, asks the same.
    await db.query("update credit_purchases set clawback = $2 where entitlement = $1 and clawback is null", [row.entitlement, total]);
    const { rows: [decided] } = await db.query("select clawback, unrecovered from credit_purchases where entitlement = $1", [row.entitlement]);
    let amount = Number(decided.clawback);
    let owed = Number(decided.unrecovered ?? 0);
    const product = row.product === "plan" ? "camelBot Plus" : `${row.credits ?? PRODUCT_CREDITS[row.product]} credits`;
    for (let attempt = 0; amount > 0; attempt++) {
      // A refunded plan takes its month's lot first; a pack, credit that never expires (camelRun's order for a refund).
      const lotMonth = months.find(month => month.lot);
      const posted = await credits.refund(row.owner, {
        amount, key: `discord-refund:${row.entitlement}`, reference: `Refunded in Discord: ${product}`, description: `Refunded in Discord: ${product}`,
        metadata: { entitlement: row.entitlement, product: row.product, test: row.test }, ...(lotMonth ? { lot: monthKey(lotMonth) } : {}),
      });
      if ("entry" in posted) break;
      if (attempt >= 2) throw new Error(`camelRun refused the refund of ${row.entitlement} three times (refundable ${posted.refundable})`);
      // Less there than was granted: take what there is (camelRun took nothing, so the key is still free); the rest is owed.
      const less = Math.min(amount, posted.refundable);
      owed += amount - less;
      amount = less;
      await db.query("update credit_purchases set clawback = $2, unrecovered = $3 where entitlement = $1", [row.entitlement, amount, owed]);
    }
    if (owed > 0) {
      await credits.adjust(row.owner, {
        amount: -owed, key: `discord-refund-debt:${row.entitlement}`, reference: `Refunded in Discord: ${product}, credits already spent`,
        metadata: { entitlement: row.entitlement, product: row.product, test: row.test, owed: true },
      });
    }
    await db.query(`update credit_purchases set clawed_back_at = now(), clawed_back = $2, unrecovered = $3, ended_at = case when product = 'plan' then coalesce(ended_at, now()) end
      where entitlement = $1 and clawed_back_at is null`, [row.entitlement, amount, owed]);
    for (const month of months) {
      await db.query("update credit_plan_months set expired = 0, expired_at = now(), clawed_back = true where subscription = $1 and period_start = $2 and expired_at is null", [month.subscription, month.period_start]);
    }
    const line = { type: "purchase_refunded", owner: row.owner, entitlement: row.entitlement, product: row.product, test: row.test, credits: amount / CREDIT_MICRO_USD, unrecovered: owed / CREDIT_MICRO_USD };
    if (owed > 0) console.error(JSON.stringify({ ...line, reason: "the balance had less than was granted: the rest was spent, and is owed (the balance is below zero until a purchase repays it)" }));
    else console.log(JSON.stringify(line));
    if (row.product === "plan") this.onPlan?.(row.owner);
  }

  /**
   * Discord's lists against ours: our confirmed SKUs' entitlements, deleted ones too (packs bought in the window, since
   * Discord never refunds a pack; plans all), each handled as its event would be. A live plan whose month is over has its
   * subscription read. Events handled a month ago go.
   */
  async reconcile(): Promise<void> {
    const packs = CREDIT_PRODUCTS.filter(product => product !== "plan" && this.confirmed.has(product)).map(product => this.skus.sku[product]);
    const listed = [
      ...packs.length ? await this.list(packs, snowflakeAt(Date.now() - (this.options.packWindowDays ?? 31) * DAY_MS)) : [],
      ...this.confirmed.has("plan") ? await this.list([this.skus.sku.plan], "0") : [],
    ];
    let failed = 0;
    for (const e of listed) {
      await this.entitlement(e).catch(error => {
        failed++;
        console.error(JSON.stringify({ type: "purchase_reconcile_failed", entitlement: e.id, error: clip(error) }));
      });
    }
    await this.options.db.query("delete from credit_events where done_at < now() - interval '30 days'");
    console.log(JSON.stringify({ type: "metric", name: "purchases_reconciled", entitlements: listed.length, failed }));
  }

  /**
   * Our app's entitlements to `skus`, deleted ones too, oldest first from the entitlement id `after` (`"0"`: all), a page
   * of 100 at a time. Always with `after`: without it Discord lists the newest first, and paging on from there misses
   * the older ones.
   */
  private async list(skus: string[], after: string): Promise<Entitlement[]> {
    const all: Entitlement[] = [];
    for (let cursor = after; ;) {
      const page = await this.options.rest.get<Entitlement[]>(`/applications/${this.applicationId}/entitlements`, {
        query: { sku_ids: skus.join(","), exclude_deleted: false, limit: 100, after: cursor },
      });
      all.push(...page);
      if (page.length < 100) return all;
      cursor = page.reduce((most, e) => (BigInt(e.id) > BigInt(most) ? e.id : most), page[0]!.id);
    }
  }

  /**
   * A person's wallet: their balance from camelRun, in whole credits; and their plan while it is live (not deleted, not
   * past its end), with what is left of its latest month and when the next comes (null once it ends, at endsAt). A plan
   * cancelled in Discord (its subscription ENDING) doesn't renew: it ends at its period's end, and is over once that
   * has passed, though Discord's word that its entitlement ended may come later.
   */
  async wallet(owner: string): Promise<Wallet> {
    const user = await this.options.credits.get(owner);
    const { db } = this.options;
    const { rows: [plan] } = await db.query(`
      select p.ends_at, s.status, s.period_end from credit_purchases p
      left join lateral (
        select status, period_end from credit_subscriptions s where s.subscription = p.subscription or (p.subscription is null and s.owner = p.owner)
        order by s.updated_at desc limit 1) s on true
      where p.owner = $1 and p.product = 'plan' and not p.deleted and p.ended_at is null and (p.ends_at is null or p.ends_at > now())
      order by p.received_at desc limit 1`, [owner]);
    const ending = plan?.status === ENDING;
    const endsAt = (plan?.ends_at ?? (ending ? plan.period_end : null)) as Date | null;
    if (!plan || (endsAt && endsAt.getTime() <= Date.now())) return { credits: signedCreditsOf(user.balance), plan: null };
    const { rows: [month] } = await db.query("select * from credit_plan_months where owner = $1 and granted_at is not null and expired_at is null order by period_start desc limit 1", [owner]);
    return {
      credits: signedCreditsOf(user.balance),
      plan: {
        left: month ? creditsOf(await this.leftover(month, user)) : 0,
        renewsAt: endsAt || ending ? null : (month?.period_end as Date | null)?.toISOString() ?? null,
        endsAt: endsAt?.toISOString() ?? (ending ? (month?.period_end as Date | null)?.toISOString() ?? null : null),
      },
    };
  }

  /**
   * Take `credits` from a person's balance, once per key (key as given; the same key again answers true and takes
   * nothing more). It is a camelRun spend (the soonest expiring credits first: a Plus month's before packs'), refused
   * whole when the balance less what calls in flight hold is short (409 INSUFFICIENT_BALANCE): then false, nothing taken
   * and nothing recorded, so the same key may be tried again later (once they have the credits). Spends before
   * 2026-11-03 were posted as refunds: their key again is camelRun's IDEMPOTENCY_CONFLICT, and was taken already.
   */
  async spend(owner: string, credits: number, key: string, reference: string, description?: string): Promise<boolean> {
    if (!Number.isInteger(credits) || credits <= 0) throw new Error(`A spend is a whole number of credits above 0, not ${credits}`);
    let posted: Awaited<ReturnType<EndUserCredits["spend"]>>;
    try {
      posted = await this.options.credits.spend(owner, { amount: microOfCredits(credits), key, reference, ...(description ? { description } : {}), metadata: { spend: true } });
    } catch (error) {
      if (!(error instanceof CamelRunError) || error.status !== 409 || error.code !== "IDEMPOTENCY_CONFLICT") throw error;
      // Posted as a refund before spends (recorded then in credit_spends, with these credits): taken already. Any other
      // conflict is the key used for another entry (other words), refused.
      const { rows: [before] } = await this.options.db.query("select credits from credit_spends where key = $1 and owner = $2 and posted_as = 'refund'", [key, owner]);
      if (!before || before.credits !== credits) throw error;
      console.log(JSON.stringify({ type: "credit_spend_posted_as_refund", owner, credits, key }));
      posted = { entry: null as never, replayed: true };
    }
    if (!("entry" in posted)) {
      console.log(JSON.stringify({ type: "credit_spend_refused", owner, credits, key, available: creditsOf(posted.refundable) }));
      return false;
    }
    await this.options.db.query("insert into credit_spends (key, owner, credits, reference, posted_as) values ($1, $2, $3, $4, 'spend') on conflict (key) do nothing", [key, owner, credits, reference]);
    if (!posted.replayed) console.log(JSON.stringify({ type: "credit_spent", owner, credits, key }));
    return true;
  }
}

/**
 * The ops tool `purchases` (src/ops/mcp.ts): each UTC day of the last `days`, today's so far the last, from our records.
 * Tests (Application Test Mode) are counted apart, and so are the team's accounts' purchases (`team`, OPS_MCP_USERS):
 * Discord gives the app's team its products free, so theirs are real purchases at $0, never sales. Credits as camelRun
 * moved them; gross at Discord's list prices.
 */
export async function purchasesReport(db: Db, days: number, team: string[] = []) {
  // Each query's parameters: the team ($1, for TEAM_SQL) and the days ($2).
  const window = `(granted_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int`;
  const params = [team, days];
  const [packs, months, expired, refunds, spends, open] = await Promise.all([
    db.query(`select to_char((granted_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, product, test, ${TEAM_SQL("owner")} as team, count(*)::int as n, coalesce(sum(credits), 0)::int as credits
      from credit_purchases where product <> 'plan' and granted_at is not null and ${window} group by 1, 2, 3, 4`, params),
    db.query(`select to_char((granted_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test, ${TEAM_SQL("owner")} as team, count(*) filter (where first)::int as starts, count(*) filter (where not first)::int as renewals, coalesce(sum(credits), 0)::int as credits
      from (select *, row_number() over (partition by subscription order by period_start) = 1 as first from credit_plan_months) m
      where granted_at is not null and ${window} group by 1, 2, 3`, params),
    db.query(`select to_char((expired_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test or ${TEAM_SQL("owner")} as apart, count(*)::int as n, coalesce(sum(expired), 0)::bigint as micro
      from credit_plan_months where expired_at is not null and not clawed_back and (expired_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int group by 1, 2`, params),
    db.query(`select to_char((clawed_back_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test or ${TEAM_SQL("owner")} as apart, count(*)::int as n, coalesce(sum(clawed_back), 0)::bigint as micro, coalesce(sum(unrecovered), 0)::bigint as unrecovered
      from credit_purchases where clawed_back_at is not null and (clawed_back_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int group by 1, 2`, params),
    db.query(`select to_char((spent_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, count(*)::int as n, coalesce(sum(credits), 0)::int as credits
      from credit_spends where (spent_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int and not ${TEAM_SQL("owner")} group by 1`, params),
    db.query(`select
      (select count(*)::int from credit_purchases where product = 'plan' and not test and not ${TEAM_SQL("owner")} and not deleted and ended_at is null and (ends_at is null or ends_at > now())) as live_plans,
      (select count(*)::int from credit_events where done_at is null) as events_waiting,
      (select count(*)::int from credit_events where done_at is null and tries > 0) as events_failing,
      (select error from credit_events where done_at is null and tries > 0 order by id desc limit 1) as event_error,
      (select count(*)::int from credit_purchases where granted_at is not null and consumed_at is null and not deleted and product <> 'plan') as unconsumed,
      (select max(at) from ops_events where kind = 'credit_skus_wrong' and at > now() - interval '1 day') as skus_wrong_at`, [team]),
  ]);
  const credits = (micro: unknown) => Math.round(Number(micro) / CREDIT_MICRO_USD * 100) / 100;
  const rows = new Map<string, Record<string, number | string>>();
  const today = Date.now();
  for (let back = days - 1; back >= 0; back--) {
    const day = utcDay(today - back * DAY_MS);
    rows.set(day, {
      day, pack500: 0, pack1000: 0, pack2500: 0, plan_starts: 0, plan_renewals: 0, credits_granted: 0, credits_expired: 0, months_expired: 0,
      refunds: 0, credits_clawed_back: 0, credits_unrecovered: 0, spends: 0, credits_spent: 0, gross_usd: 0, tests: 0, team: 0,
    });
  }
  const add = (day: string, field: string, value: number) => {
    const row = rows.get(day);
    if (row) row[field] = Math.round(((row[field] as number) + value) * 100) / 100;
  };
  for (const row of packs.rows) {
    if (row.test) { add(row.day, "tests", row.n); continue; }
    if (row.team) { add(row.day, "team", row.n); continue; }
    add(row.day, row.product, row.n);
    add(row.day, "credits_granted", row.credits);
    add(row.day, "gross_usd", row.n * LIST_PRICE_USD[row.product as CreditProduct]);
  }
  for (const row of months.rows) {
    if (row.test) { add(row.day, "tests", row.starts + row.renewals); continue; }
    if (row.team) { add(row.day, "team", row.starts + row.renewals); continue; }
    add(row.day, "plan_starts", row.starts);
    add(row.day, "plan_renewals", row.renewals);
    add(row.day, "credits_granted", row.credits);
    add(row.day, "gross_usd", (row.starts + row.renewals) * LIST_PRICE_USD.plan);
  }
  for (const row of expired.rows) {
    if (row.apart) continue;
    add(row.day, "months_expired", row.n);
    add(row.day, "credits_expired", credits(row.micro));
  }
  for (const row of refunds.rows) {
    if (row.apart) continue;
    add(row.day, "refunds", row.n);
    add(row.day, "credits_clawed_back", credits(row.micro));
    add(row.day, "credits_unrecovered", credits(row.unrecovered));
  }
  for (const row of spends.rows) {
    add(row.day, "spends", row.n);
    add(row.day, "credits_spent", row.credits);
  }
  const list = [...rows.values()];
  const sum = (field: string) => Math.round(list.reduce((total, row) => total + (row[field] as number), 0) * 100) / 100;
  const state = open.rows[0];
  return {
    rows: list,
    summary: {
      days, packs: sum("pack500") + sum("pack1000") + sum("pack2500"), plan_starts: sum("plan_starts"), plan_renewals: sum("plan_renewals"),
      credits_granted: sum("credits_granted"), credits_expired: sum("credits_expired"), refunds: sum("refunds"), credits_clawed_back: sum("credits_clawed_back"),
      credits_unrecovered: sum("credits_unrecovered"), spends: sum("spends"), credits_spent: sum("credits_spent"), gross_usd: sum("gross_usd"), tests: sum("tests"), team: sum("team"),
      live_plans: state.live_plans, events_waiting: state.events_waiting, events_failing: state.events_failing,
      event_error: state.event_error === null ? null : String(state.event_error).slice(0, 300), unconsumed: state.unconsumed, skus_wrong_at: state.skus_wrong_at,
    },
  };
}

/**
 * What is left of a plan month (see Purchases.leftover), in camelRun's units: a lot's remaining as camelRun keeps it;
 * a month granted before lots, its grant less the paid spend since it and the credits spent since, never below 0 nor
 * above the balance calls in flight don't hold.
 */
export async function monthLeftover(db: Db, credits: EndUserCredits, month: MonthRow, user?: EndUser): Promise<number> {
  const person = user ?? await credits.get(month.owner);
  // A lot: camelRun keeps what is left of it (spent first, by AI and spends alike).
  if (month.lot) return lotsOf(person).find(lot => lot.key === monthKey(month))?.remaining ?? 0;
  const granted = month.granted_at?.getTime() ?? Date.now();
  // camelRun reads at most 366 days at a time.
  const from = utcDay(Math.max(granted, Date.now() - 365 * DAY_MS));
  let paid = 0;
  for (let to: string | undefined, pages = 0; pages < 12; pages++) {
    const page = await credits.days(month.owner, { from, ...(to ? { to } : {}), limit: 100 });
    paid += page.days.reduce((sum, day) => sum + day.paidCharged, 0);
    if (!page.next) break;
    to = page.next;
  }
  if (from === utcDay(granted)) paid = Math.max(0, paid - Number(month.paid_before ?? 0));
  const { rows: [spent] } = await db.query("select coalesce(sum(credits), 0)::int as credits from credit_spends where owner = $1 and spent_at >= $2", [month.owner, new Date(granted)]);
  const left = microOfCredits(month.credits) - paid - microOfCredits(spent.credits);
  return Math.max(0, Math.min(left, person.balance - person.held));
}

/** One Plus month in the plan-lots migration: a person's balance by when it expires, before and after. */
export interface PlanLotRow {
  owner: string; key: string; periodEnd: string | null; credits: number;
  /** In credits: the balance, what lots already hold of it, what of it never expires, before and after. */
  balance: number; lotsBefore: number; neverBefore: number; lot: number; neverAfter: number; balanceAfter: number;
  /** mark: the month's leftover becomes a lot; empty: nothing left of it (no lot, marked done); skip: why it waits. */
  action: "mark" | "empty" | "skip"; reason?: string;
  /** With apply: what was done, and the balance read again after it (it must equal the one before). */
  done?: "marked" | "empty" | "failed"; error?: string; balanceRead?: number;
}

/**
 * The plan-lots migration (scripts/ops.ts plan-lots): each Plus month granted before lots, still open, whose end is
 * ahead, has what is left of it (monthLeftover) marked in camelRun as a lot expiring at the period's end, so camelRun
 * takes it away then instead of expireMonth. Marking moves no balance: each row says the balance before and after,
 * which must be equal, and what of it never expires. A dry run (`apply` false) reads only. With `apply`, each row is
 * marked (once per key in camelRun), then flagged `lot`, then the balance read again.
 */
export async function planLots(db: Db, credits: EndUserCredits, { apply = false, now = Date.now() } = {}): Promise<{ apply: boolean; rows: PlanLotRow[]; ok: boolean }> {
  const { rows: months } = await db.query<MonthRow>("select * from credit_plan_months where granted_at is not null and expired_at is null and not lot order by owner, period_start");
  const rows: PlanLotRow[] = [];
  for (const month of months) {
    const person = await credits.get(month.owner);
    const left = await monthLeftover(db, credits, month, person);
    const lotsBefore = lotsOf(person).filter(lot => lot.expiresAt !== null).reduce((sum, lot) => sum + lot.remaining, 0);
    const end = month.period_end?.getTime() ?? null;
    const reason = end === null ? "its period's end isn't known: expireMonth takes it away when the next month comes"
      : end <= now + 60_000 ? "its period ends within a minute: expireMonth takes it away"
      : end > now + 400 * DAY_MS ? "its period ends more than 400 days ahead" : undefined;
    const action: PlanLotRow["action"] = reason ? "skip" : left > 0 ? "mark" : "empty";
    const lot = action === "mark" ? left : 0;
    const row: PlanLotRow = {
      owner: month.owner, key: monthKey(month), periodEnd: month.period_end?.toISOString() ?? null, credits: month.credits,
      balance: creditsOf(person.balance), lotsBefore: creditsOf(lotsBefore), neverBefore: creditsOf(person.balance - lotsBefore),
      lot: creditsOf(lot), neverAfter: creditsOf(person.balance - lotsBefore - lot), balanceAfter: creditsOf(person.balance), action, ...(reason ? { reason } : {}),
    };
    if (apply && action !== "skip") {
      try {
        if (action === "mark") await credits.markLot(month.owner, { key: row.key, amount: lot, expiresAt: end! });
        await db.query("update credit_plan_months set lot = true where subscription = $1 and period_start = $2", [month.subscription, month.period_start]);
        row.done = action === "mark" ? "marked" : "empty";
        row.balanceRead = creditsOf((await credits.get(month.owner)).balance);
      } catch (error) {
        row.done = "failed";
        row.error = clip(error, 300);
      }
    }
    rows.push(row);
  }
  // Every row's balance is unchanged: before and after, and, applied, as read again (spend in between may lower it).
  const ok = rows.every(row => row.balanceAfter === row.balance && row.neverAfter >= 0 && row.done !== "failed");
  return { apply, rows, ok };
}
