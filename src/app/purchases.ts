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
import { createHash, randomUUID } from "node:crypto";
import { withOwnerLock } from "./owner-lock.ts";
import { activeDiscordPlan } from "./discord-plan.ts";
import { tierLimits } from "../shared/tiers.ts";
import { CREDIT_OFFERS, isPlanProduct, tierOfProduct, type PlanProduct } from "../shared/paywall.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { DiscordApiError, type DiscordRest } from "../discord/rest.ts";
import type { Claim, Ownership } from "../storage/ownership.ts";
import { clip, opsEvent, writeOpsEvent } from "../ops/events.ts";
import { TEAM_SQL } from "../ops/queries.ts";
import type { EndUser } from "@camelai/run";
import type { EndUserCredits } from "./credits.ts";
import { CamelRunError, lotsOf } from "./camelrun.ts";
import { LOCAL_CREDIT_TENANT, LocalCreditError } from "./local-end-user-credits.ts";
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
export const SKU_TYPE: Readonly<Record<CreditProduct, number>> = Object.freeze({ pack500: 3, pack1000: 3, pack2500: 3, plan: 5, pro: 5 });
/** What each sells at in Discord, in USD (docs/paid-credits.md): the ops tool's gross. */
export const LIST_PRICE_USD: Readonly<Record<CreditProduct, number>> = Object.freeze(Object.fromEntries(CREDIT_PRODUCTS.map(product => [product, CREDIT_OFFERS[product].priceUsd])) as Record<CreditProduct, number>);
export const PURCHASES_ACTOR = "ops:purchases";
/** `ops_state` key recording when the last full 31-day Discord entitlement reconcile finished across isolates/nodes. */
export const PURCHASES_RECONCILED_AT_KEY = "purchases_reconciled_at";
/** `ops_state` expiring row lease serializing `Purchases` rounds and support repairs without holding an open PG tx. */
export const PURCHASES_LEASE_KEY = "purchases_lease";
const PURCHASES_LEASE_SECONDS = 120;
const PURCHASES_LEASE_RENEW_MS = 40_000;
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
  /** How long the `ops_state` serialization lease stays valid without renewal (120 s). */
  leaseSeconds?: number;
  /** How often an active `exclusive()` run renews its `ops_state` lease (40 s). */
  leaseRenewMs?: number;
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
  granted_at: Date | null; expired: string | null; expired_at: Date | null;
  /** Its credits are a camelRun lot that expires at the period's end: every month since the plan-lots migration (2026-11-03). */
  lot: boolean; lot_key?: string | null; provider?: string;
  tier?: "plus" | "pro" | null; clawed_back?: boolean;
}

/** A product whose SKU id Discord doesn't list with its type: its purchases wait (checkSkus). */
class Held extends Error {
  constructor(product: CreditProduct) { super(`${product}'s SKU is not confirmed in Discord (credit_skus_wrong): its purchases wait`); this.name = "Held"; }
}

/** Thrown when `Purchases.exclusive()` loses its `ops_state` lease (renewal failed, expired, or taken by another worker). */
export class PurchasesLeaseLostError extends Error {
  constructor(message = "Purchases lease lost") {
    super(message);
    this.name = "PurchasesLeaseLostError";
  }
}

interface ActiveLease {
  token: string;
  leaseSeconds: number;
  lost: boolean;
  controller: AbortController;
}

const utcDay = (at: Date | number) => new Date(at).toISOString().slice(0, 10);
/** A plan month's grant key in camelRun, which is its lot's too. */
const monthKey = (month: Pick<MonthRow, "subscription" | "period_start" | "lot_key" | "provider">) =>
  month.lot_key ?? `${month.provider ?? "discord"}-plan:${month.subscription}:${month.period_start.toISOString()}`;
const upgradeKey = (subscription: string, start: string) => `discord-plan-upgrade:${subscription}:${start}:pro`;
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
  private skusChecked = false;
  /** Told a person's plan started a month or ended (refunded too), so what follows the plan (src/app/made-with-off.ts) needn't wait. */
  onPlan?: (owner: string) => void;
  private triedAt = 0;
  /** Products whose SKU Discord lists with the right type (checkSkus); the others are held. */
  private readonly confirmed = new Set<CreditProduct>();
  /** Stopped (a drain): no round starts, an event received included; the one under way finishes (settled). */
  private stopped = false;
  /** Currently held `ops_state` serialization lease for an in-flight `exclusive()` call. */
  private activeLease?: ActiveLease;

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
   * Pass `{ run: false }` when the caller delegates processing to a background queue (e.g. Cloudflare Workers gateway
   * dispatch) so the ingress request never blocks on Discord REST / CamelRun HTTP calls.
   */
  async receive(type: string, data: unknown, options: { run?: boolean } = {}): Promise<boolean> {
    if (!PURCHASE_EVENTS.includes(type) || !data || typeof data !== "object") return false;
    const id = String((data as { id?: unknown }).id ?? "");
    const key = `${type}:${id}:${createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24)}`;
    const { rowCount } = await this.options.db.query("insert into credit_events (key, type, data, node) values ($1, $2, $3, $4) on conflict (key) do nothing",
      [key, type, JSON.stringify(data), this.options.node]);
    if (!rowCount) return false;
    console.log(JSON.stringify({ type: "purchase_event", event: type, id }));
    if (options.run !== false) void this.run();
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

  private markLeaseLost(lease: ActiveLease, reason: string): void {
    if (lease.lost) return;
    lease.lost = true;
    lease.controller.abort(new PurchasesLeaseLostError(reason));
    console.error(JSON.stringify({ type: "purchases_lease_lost", node: this.options.node, reason }));
  }

  private assertLeaseHeld(): void {
    const lease = this.activeLease;
    if (!lease) return;
    if (lease.lost || lease.controller.signal.aborted) {
      const reason = lease.controller.signal.reason;
      throw reason instanceof PurchasesLeaseLostError
        ? reason
        : new PurchasesLeaseLostError(typeof reason === "string" ? reason : "Purchases lease lost");
    }
  }

  private async verifyLeaseHeld(): Promise<void> {
    this.assertLeaseHeld();
    const lease = this.activeLease;
    if (!lease) return;
    const { rowCount } = await this.options.db.query(
      `select 1 from ops_state where key = $1 and value = $2 and updated_at >= now() - make_interval(secs => $3)`,
      [PURCHASES_LEASE_KEY, lease.token, lease.leaseSeconds],
    );
    if (!rowCount) {
      this.markLeaseLost(lease, "lease row missing, expired, or taken by another worker");
      throw new PurchasesLeaseLostError("lease row missing, expired, or taken by another worker");
    }
  }

  /**
   * Re-verifies the `ops_state` serialization lease INSIDE an open Postgres transaction and holds a `FOR SHARE`
   * lock on the lease row until commit/rollback so another worker cannot take over mid-transaction.
   */
  private async assertLeaseInTx(sql: Sql, reason: string): Promise<void> {
    this.assertLeaseHeld();
    const lease = this.activeLease;
    if (!lease) return;
    const { rowCount } = await sql.query(
      `select 1 from ops_state
       where key = $1 and value = $2 and updated_at >= now() - make_interval(secs => $3)
       for share`,
      [PURCHASES_LEASE_KEY, lease.token, lease.leaseSeconds],
    );
    if (!rowCount) {
      this.markLeaseLost(lease, reason);
      throw new PurchasesLeaseLostError(reason);
    }
  }

  /**
   * Support repair and the background round must not race a grant against a refund on another node or Worker.
   * Uses an expiring `ops_state` row lease with separate short queries (matching `worker-rounds.ts`) instead of an
   * open `BEGIN` transaction, so slow Discord REST / CamelRun HTTP calls never hold an idle Postgres transaction or
   * pin a pool connection (even on a size-1 pool or Hyperdrive).
   */
  private async exclusive<T>(work: () => Promise<T>): Promise<T | undefined> {
    const token = randomUUID();
    const leaseSeconds = this.options.leaseSeconds ?? PURCHASES_LEASE_SECONDS;
    const renewMs = this.options.leaseRenewMs ?? PURCHASES_LEASE_RENEW_MS;
    const { rows } = await this.options.db.query(
      `insert into ops_state (key, value, updated_at) values ($1, $2, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()
       where ops_state.updated_at < now() - make_interval(secs => $3)
       returning key`,
      [PURCHASES_LEASE_KEY, token, leaseSeconds],
    );
    if (!rows.length) return undefined;
    const lease: ActiveLease = { token, leaseSeconds, lost: false, controller: new AbortController() };
    this.activeLease = lease;
    let renewing: Promise<unknown> | undefined;
    let done = false;
    const timer = setInterval(() => {
      if (done || lease.lost || renewing) return;
      renewing = this.options.db
        .query(
          `update ops_state set updated_at = now()
           where key = $1 and value = $2 and updated_at >= now() - make_interval(secs => $3)`,
          [PURCHASES_LEASE_KEY, token, leaseSeconds],
        )
        .then((res) => {
          if (!res.rowCount) {
            clearInterval(timer);
            this.markLeaseLost(lease, "lease renewal returned 0 rows (expired or taken by another worker)");
          }
        })
        .catch((error) => {
          clearInterval(timer);
          this.markLeaseLost(lease, `lease renewal failed: ${clip(error)}`);
        })
        .finally(() => { renewing = undefined; });
    }, renewMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      return await work();
    } finally {
      done = true;
      clearInterval(timer);
      await renewing;
      if (this.activeLease === lease) this.activeLease = undefined;
      await this.options.db.query("delete from ops_state where key = $1 and value = $2", [PURCHASES_LEASE_KEY, token]).catch(() => {});
    }
  }

  private async round(): Promise<{ events: number } | undefined> {
    const { ownership } = this.options;
    if (!this.claim || !ownership.holds(this.claim)) {
      if (Date.now() - this.triedAt < LEASE_TRY_MS) return undefined;
      this.triedAt = Date.now();
      const taken = await ownership.acquire(PURCHASES_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
      // Re-read the persisted reconcile timestamp from `ops_state` on lease acquisition.
      this.reconciledAt = 0;
    }
    return this.exclusive(() => this.processRound());
  }

  private configuredProducts() {
    return CREDIT_PRODUCTS.filter(product => this.skus.sku[product] !== undefined);
  }

  /** Serialized background work: process pending events, consumes, and plan endings; full 31-day reconcile at most every `reconcileMs`. */
  private async processRound(): Promise<{ events: number }> {
    const reconcileMs = this.options.reconcileMs ?? 5 * 60_000;
    let lastReconciledMs = this.reconciledAt;
    if (Date.now() - lastReconciledMs >= reconcileMs) {
      const { rows: [state] } = await this.options.db.query<{ value: string; updated_at: Date }>(
        "select value, updated_at from ops_state where key = $1",
        [PURCHASES_RECONCILED_AT_KEY],
      );
      if (state) {
        const parsed = Number(state.value);
        const persistedMs = Number.isFinite(parsed) && parsed > 0 ? parsed : new Date(state.updated_at).getTime();
        if (Number.isFinite(persistedMs) && persistedMs > lastReconciledMs) lastReconciledMs = persistedMs;
      }
    }
    const reconcile = Date.now() - lastReconciledMs >= reconcileMs;
    if (!reconcile && lastReconciledMs > this.reconciledAt) this.reconciledAt = lastReconciledMs;
    if (this.confirmed.size < this.configuredProducts().length && (reconcile || !this.skusChecked)) {
      await this.verifyLeaseHeld();
      await this.checkSkus();
    }
    await this.verifyLeaseHeld();
    const events = await this.handleEvents();
    await this.verifyLeaseHeld();
    await this.consumeDue();
    await this.verifyLeaseHeld();
    await this.endDue();
    if (reconcile) {
      await this.verifyLeaseHeld();
      await this.reconcile();
      await this.verifyLeaseHeld();
      const finishedAt = Date.now();
      this.reconciledAt = finishedAt;
      const lease = this.activeLease;
      await this.options.db.query(
        `insert into ops_state (key, value, updated_at)
         select $1, $2, now()
         where $3::text is null or exists (
           select 1 from ops_state where key = $4 and value = $3 and updated_at >= now() - make_interval(secs => $5)
         )
         on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at`,
        [PURCHASES_RECONCILED_AT_KEY, String(finishedAt), lease?.token ?? null, PURCHASES_LEASE_KEY, lease?.leaseSeconds ?? PURCHASES_LEASE_SECONDS],
      );
    }
    return { events };
  }

  /**
   * Which products' SKU ids Discord lists with their type (SKU_TYPE): those are handled; any other is held and said
   * loudly. Asked until every product is confirmed: a failed read leaves them held until it answers.
   */
  async checkSkus(requireFresh = false): Promise<void> {
    const { rest, db, node } = this.options;
    let listed: Array<{ id: string; type: number; name?: string }>;
    try {
      listed = await rest.get(`/applications/${this.applicationId}/skus`);
    } catch (error) {
      console.error(JSON.stringify({ type: "credit_skus_unread", error: clip(error) }));
      if (requireFresh) throw error;
      return;
    }
    this.skusChecked = true;
    const wrong: Array<{ product: CreditProduct; sku: string; type: number | null; want: number }> = [];
    for (const product of this.configuredProducts()) {
      const sku = listed.find(entry => entry.id === this.skus.sku[product]);
      if (sku?.type === SKU_TYPE[product]) this.confirmed.add(product);
      else { this.confirmed.delete(product); wrong.push({ product, sku: this.skus.sku[product]!, type: sku?.type ?? null, want: SKU_TYPE[product] }); }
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
    await this.verifyLeaseHeld();
    const { rows } = await db.query("select id, type, data, tries from credit_events where done_at is null and key not like 'stripe:%' and next_at <= now() order by id limit 50");
    for (const row of rows) {
      await this.verifyLeaseHeld();
      try {
        await this.handle(row.type, row.data);
        await this.verifyLeaseHeld();
        const lease = this.activeLease;
        const done = await db.query(
          `update credit_events set done_at = now(), error = null
           where id = $1 and ($2::text is null or exists (
             select 1 from ops_state where key = $3 and value = $2 and updated_at >= now() - make_interval(secs => $4)
           ))`,
          [row.id, lease?.token ?? null, PURCHASES_LEASE_KEY, lease?.leaseSeconds ?? PURCHASES_LEASE_SECONDS],
        );
        if (lease && !done.rowCount) {
          this.markLeaseLost(lease, "lease lost before marking credit_events done");
          throw new PurchasesLeaseLostError("lease lost before marking credit_events done");
        }
      } catch (error) {
        if (error instanceof PurchasesLeaseLostError) throw error;
        await this.verifyLeaseHeld();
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
    if (!isPlanProduct(product)) {
      await this.grantPack(row);
      return this.consume(row);
    }
    if (ended(row)) return this.endPlan(row);
    if (await this.monthDue(row)) for (const subscription of await this.subscriptions(row.owner, product)) await this.subscription(subscription);
  }

  /** Write what Discord says of an entitlement (deleted stays deleted; a subscription once known is kept); the row. */
  private async record(e: Entitlement, product: CreditProduct): Promise<PurchaseRow> {
    await this.verifyLeaseHeld();
    const record = () => transaction(this.options.db, async (sql) => {
      await this.assertLeaseInTx(sql, "lease lost before recording entitlement");
      const { rows: [row] } = await sql.query(`
        insert into credit_purchases (entitlement, owner, sku, product, type, test, subscription, starts_at, ends_at, deleted, deleted_at, consumed_at)
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, case when $10 then now() end, case when $11 then now() end)
        on conflict (entitlement) do update set
          starts_at = coalesce(excluded.starts_at, credit_purchases.starts_at), ends_at = excluded.ends_at,
          subscription = coalesce(credit_purchases.subscription, excluded.subscription),
          deleted = credit_purchases.deleted or excluded.deleted, deleted_at = coalesce(credit_purchases.deleted_at, excluded.deleted_at),
          consumed_at = coalesce(credit_purchases.consumed_at, excluded.consumed_at)
        returning *, (xmax = 0) as inserted`,
      [e.id, e.user_id, e.sku_id, product, e.type, e.type === TEST_MODE, e.subscription_id ?? null, iso(e.starts_at), iso(e.ends_at), e.deleted === true, e.consumed === true]);
      if (row.inserted && isPlanProduct(product) && live(row)) {
        const stripe = await activeDiscordPlan(sql, row.owner, "stripe");
        if (stripe) {
          const detail = { entitlement: e.id, stripe_entitlement: stripe.entitlement };
          await writeOpsEvent(sql, "plan_both_providers", row.owner, detail, this.options.node);
          console.error(JSON.stringify({ type: "plan_both_providers", owner: row.owner, ...detail }));
        }
      }
      return row;
    });
    return isPlanProduct(product) && e.user_id ? withOwnerLock(this.options.db, e.user_id, record) : record();
  }

  /** A pack's credits, once (key `discord:<entitlement>`), posted atomically with `granted_at` under row + lease fencing. */
  private async grantPack(row: PurchaseRow): Promise<void> {
    if (row.granted_at) return;
    await this.verifyLeaseHeld();
    const credits = PRODUCT_CREDITS[row.product];
    const granted = await transaction(this.options.db, async (sql) => {
      await this.assertLeaseInTx(sql, "lease lost before pack grant");
      const { rows: [fence] } = await sql.query<{
        deleted: boolean;
        granted_at: Date | null;
        clawed_back_at: Date | null;
      }>(
        "select deleted, granted_at, clawed_back_at from credit_purchases where entitlement = $1 for update",
        [row.entitlement],
      );
      if (!fence || fence.deleted || fence.granted_at || fence.clawed_back_at) return false;
      await this.options.credits.grant(row.owner, {
        amount: microOfCredits(credits), key: `discord:${row.entitlement}`, reference: `${credits} credits bought in Discord${row.test ? " (test)" : ""}`,
        metadata: { entitlement: row.entitlement, sku: row.sku, product: row.product, test: row.test },
      }, sql);
      await sql.query("update credit_purchases set granted_at = now(), credits = $2 where entitlement = $1 and granted_at is null", [row.entitlement, credits]);
      return true;
    });
    if (!granted) return;
    row.granted_at = new Date();
    console.log(JSON.stringify({ type: "purchase_granted", owner: row.owner, entitlement: row.entitlement, product: row.product, credits, test: row.test }));
  }

  /**
   * A granted pack consumed in Discord (204), so the person can buy it again. A failure is tried again from
   * consume_after (30 s, doubling to 30 minutes): the REST client doesn't retry a POST's 5xx.
   */
  private async consume(row: PurchaseRow): Promise<void> {
    if (row.consumed_at || !row.granted_at || row.deleted || isPlanProduct(row.product)) return;
    await this.verifyLeaseHeld();
    const { db, rest } = this.options;
    try {
      await rest.post(`/applications/${this.applicationId}/entitlements/${row.entitlement}/consume`);
      await db.query("update credit_purchases set consumed_at = now(), consume_error = null where entitlement = $1", [row.entitlement]);
      row.consumed_at = new Date();
    } catch (error) {
      if (error instanceof PurchasesLeaseLostError) throw error;
      this.assertLeaseHeld();
      const tries = row.consume_tries + 1;
      const waitS = Math.min(1800, 30 * 2 ** (tries - 1));
      await db.query("update credit_purchases set consume_tries = $2, consume_after = now() + make_interval(secs => $3), consume_error = $4 where entitlement = $1", [row.entitlement, tries, waitS, clip(error)]);
      console.error(JSON.stringify({ type: "purchase_consume_failed", entitlement: row.entitlement, tries, retryInS: waitS, error: clip(error) }));
    }
  }

  /** Packs granted and not consumed whose next try is due. */
  private async consumeDue(): Promise<void> {
    await this.verifyLeaseHeld();
    const { rows } = await this.options.db.query(`
      select * from credit_purchases where granted_at is not null and consumed_at is null and not deleted and provider = 'discord' and product not in ('plan', 'pro')
        and (consume_after is null or consume_after <= now()) order by granted_at limit 20`);
    for (const row of rows as PurchaseRow[]) {
      await this.verifyLeaseHeld();
      if (this.confirmed.has(row.product)) await this.consume(row);
    }
  }

  /** Plans whose end passed, ended (the reconciler would see them too; this needs no Discord read). */
  private async endDue(): Promise<void> {
    const plans = [...this.confirmed].filter(isPlanProduct);
    if (!plans.length) return;
    await this.verifyLeaseHeld();
    const { rows } = await this.options.db.query("select * from credit_purchases where product = any($1) and provider = 'discord' and ended_at is null and not deleted and ends_at <= now() order by ends_at limit 20", [plans]);
    for (const row of rows as PurchaseRow[]) {
      await this.verifyLeaseHeld();
      await this.endPlan(row).catch(error => {
        if (error instanceof PurchasesLeaseLostError) throw error;
        console.error(JSON.stringify({ type: "plan_end_failed", entitlement: row.entitlement, error: clip(error) }));
      });
    }
  }

  /** Whether a live plan may have a month to grant: none granted yet, or its latest month's period is over. */
  private async monthDue(row: PurchaseRow): Promise<boolean> {
    const { rows: [latest] } = await this.options.db.query(`
      select period_end, credits from credit_plan_months where (entitlement = $1 or subscription = $2) and granted_at is not null order by period_start desc limit 1`,
    [row.entitlement, row.subscription]);
    return !latest?.period_end || (row.product === "pro" && latest.credits < PRODUCT_CREDITS.pro) || (latest.period_end as Date).getTime() <= Date.now();
  }

  /** A person's subscriptions to the plan, as Discord has them now. */
  private subscriptions(owner: string, product: PlanProduct): Promise<Subscription[]> {
    return this.options.rest.get<Subscription[]>(`/skus/${this.skus.sku[product]}/subscriptions`, { query: { user_id: owner } });
  }

  private subscriptionProduct(s: Subscription): PlanProduct | null {
    if (this.skus.sku.pro && s.sku_ids.includes(this.skus.sku.pro)) return "pro";
    return s.sku_ids.includes(this.skus.sku.plan) ? "plan" : null;
  }

  /**
   * A plan subscription now: its status and period's end kept (credit_subscriptions: the wallet says an ending plan
   * doesn't renew), its entitlements linked to it, and its period's month granted when one of them is live and it pays
   * for the period (not inactive). Discord sends no entitlement event when a plan renews: this is how a month after the
   * first comes.
   */
  async subscription(s: Subscription): Promise<void> {
    if (!s?.id || !s.user_id || !Array.isArray(s.sku_ids)) return;
    const product = this.subscriptionProduct(s);
    if (!product) return;
    this.hold(product);
    const { db } = this.options;
    await this.recordSubscription(s, product);
    const ids = Array.isArray(s.entitlement_ids) ? s.entitlement_ids.map(String) : [];
    const start = iso(s.current_period_start);
    if (s.status === INACTIVE || !start) return;
    const { rows } = await db.query("select * from credit_purchases where product in ('plan', 'pro') and (entitlement = any($1) or subscription = $2)", [ids, s.id]);
    const known = rows as PurchaseRow[];
    // One Discord sent us no event for yet (a SUBSCRIPTION_CREATE before its ENTITLEMENT_CREATE): read it.
    for (const id of ids.filter(id => !known.some(row => row.entitlement === id))) {
      const e = await this.options.rest.get<Entitlement>(`/applications/${this.applicationId}/entitlements/${id}`).catch(error => {
        if (error instanceof DiscordApiError && error.status === 404) return null;
        throw error;
      });
      const found = e && this.skus.product.get(e.sku_id);
      if (e && e.user_id === s.user_id && found && isPlanProduct(found)) {
        known.push(await this.record({ ...e, subscription_id: s.id }, found));
      }
    }
    const entitlement = known.find(row => row.owner === s.user_id && row.product === product && !row.ended_at && live(row));
    if (!entitlement) return;
    await this.grantMonth(s, entitlement, product, start, iso(s.current_period_end));
  }

  /** Shared status and entitlement links: support repairs must give the wallet the same state as events. */
  private async recordSubscription(s: Subscription, product: PlanProduct): Promise<void> {
    await this.verifyLeaseHeld();
    const { db } = this.options;
    await db.query(`
      insert into credit_subscriptions (subscription, owner, status, period_end, tier) values ($1, $2, $3, $4, $5)
      on conflict (subscription) do update set owner = excluded.owner, tier = excluded.tier, status = coalesce(excluded.status, credit_subscriptions.status),
        period_end = coalesce(excluded.period_end, credit_subscriptions.period_end), updated_at = now()`,
    [s.id, s.user_id, Number.isInteger(s.status) ? s.status : null, iso(s.current_period_end), tierOfProduct(product)]);
    const ids = Array.isArray(s.entitlement_ids) ? s.entitlement_ids.map(String) : [];
    if (ids.length) await db.query("update credit_purchases set subscription = $1 where entitlement = any($2) and subscription is null and owner = $3", [s.id, ids, s.user_id]);
  }

  /**
   * A plan month's credits (key `discord-plan:<subscription>:<period start>`), once: a camelRun lot that expires at
   * the period's end (`expiresAt`; 31 days from its start when Discord gives no end), spent after the bucket's free
   * amount and before packs' credits, by every bucket, and taken away by camelRun then (an `expiry` entry). A period already over (a month never granted while
   * it ran) gets nothing: its credits would expire as they came. Earlier months not yet ended are marked ended.
   */
  private async grantMonth(s: Subscription, entitlement: PurchaseRow, planProduct: PlanProduct, start: string, end: string | null): Promise<void> {
    await this.verifyLeaseHeld();
    const { db, credits } = this.options;
    const { rows: [month] } = await db.query("select * from credit_plan_months where subscription = $1 and period_start = $2", [s.id, start]);
    const endsAt = end ? Date.parse(end) : Date.parse(start) + 31 * DAY_MS;
    const tier = tierOfProduct(planProduct);
    const label = tierLimits(tier).name;
    const amount = PRODUCT_CREDITS[planProduct];
    const initialUpgrade = Boolean(month && planProduct === "pro" && month.credits < amount);
    // Discord can end or refund the previous entitlement before delivering the replacement.
    const initialReplacement = Boolean(initialUpgrade && entitlement.entitlement !== month?.entitlement);
    if (month?.granted_at && !initialUpgrade) {
      if (end && month.period_end?.toISOString() !== end) {
        await transaction(db, async (sql) => {
          await this.assertLeaseInTx(sql, "lease lost before updating plan month end");
          await sql.query("update credit_plan_months set period_end = $3 where subscription = $1 and period_start = $2", [s.id, start, end]);
        });
      }
      return;
    }
    if (month?.expired_at && !initialReplacement) return;
    if (!(endsAt > Date.now() + (month?.granted_at ? 0 : 60_000))) {
      console.error(JSON.stringify({ type: "plan_month_over", owner: s.user_id, subscription: s.id, periodStart: start, periodEnd: end, reason: "its period is over: nothing granted" }));
      return;
    }
    const outcome = await transaction(db, async (sql) => {
      await this.assertLeaseInTx(sql, "lease lost before plan month grant");
      const { rows: [fence] } = await sql.query<{
        deleted: boolean;
        ended_at: Date | null;
        clawed_back_at: Date | null;
      }>(
        "select deleted, ended_at, clawed_back_at from credit_purchases where entitlement = $1 for update",
        [entitlement.entitlement],
      );
      if (!fence || fence.deleted || fence.ended_at || fence.clawed_back_at) return null;
      const { rows: [current] } = await sql.query<MonthRow>(
        "select * from credit_plan_months where subscription = $1 and period_start = $2 for update",
        [s.id, start],
      );
      if (end && current?.granted_at && current.period_end?.toISOString() !== end) {
        await sql.query("update credit_plan_months set period_end = $3 where subscription = $1 and period_start = $2", [s.id, start, end]);
      }
      const upgrade = Boolean(current && planProduct === "pro" && current.credits < amount);
      const replacement = Boolean(upgrade && entitlement.entitlement !== current?.entitlement);
      if ((current?.expired_at && !replacement) || (current?.granted_at && !upgrade)) return null;
      let grantedBase = false;
      let baseAmount = current?.credits ?? amount;
      let baseTest = current?.test ?? entitlement.test;
      if (!current?.granted_at) {
        await sql.query(`
          insert into credit_plan_months (subscription, period_start, owner, entitlement, test, period_end, credits, tier) values ($1, $2, $3, $4, $5, $6, $7, $8)
          on conflict (subscription, period_start) do update set period_end = coalesce(excluded.period_end, credit_plan_months.period_end)`,
        [s.id, start, s.user_id, entitlement.entitlement, entitlement.test, end, amount, tier]);
        await sql.query(
          `update credit_plan_months set expired_at = now()
           where owner = $1 and granted_at is not null and expired_at is null
             and ((subscription = $2 and period_start <> $3)
               or coalesce(period_end, period_start + interval '31 days') <= now())`,
          [s.user_id, s.id, start],
        );
        // Replay the recorded grant before topping it up. A lost receipt may belong to the old Plus price or tier.
        baseAmount = current?.credits ?? amount;
        const baseLabel = current ? tierLimits(current.tier ?? "plus").name : label;
        baseTest = current?.test ?? entitlement.test;
        await credits.grant(s.user_id, {
          amount: microOfCredits(baseAmount), key: `discord-plan:${s.id}:${start}`, reference: `${baseLabel}: ${baseAmount} credits for the month from ${start.slice(0, 10)}${baseTest ? " (test)" : ""}`,
          description: `${baseLabel}: ${baseAmount} credits for the month`, expiresAt: Math.min(endsAt, Date.now() + 399 * DAY_MS),
          metadata: { subscription: s.id, entitlement: current?.entitlement ?? entitlement.entitlement, periodStart: start, test: baseTest },
        }, sql);
        await sql.query("update credit_plan_months set granted_at = now(), lot = true where subscription = $1 and period_start = $2 and granted_at is null", [s.id, start]);
        grantedBase = true;
      }
      if (upgrade && current) {
        const delta = amount - (current.clawed_back ? 0 : current.credits);
        await credits.grant(s.user_id, {
          amount: microOfCredits(delta), key: upgradeKey(s.id, start), expiresAt: endsAt,
          reference: `${label}: ${delta} upgrade credits for the month from ${start.slice(0, 10)}`,
          metadata: { subscription: s.id, entitlement: entitlement.entitlement, periodStart: start, test: entitlement.test },
        }, sql);
        await sql.query(`update credit_plan_months set credits = $3, tier = 'pro', entitlement = $4, expired_at = null, expired = null, clawed_back = false
          where subscription = $1 and period_start = $2`,
          [s.id, start, amount, entitlement.entitlement]);
      }
      return { grantedBase, baseAmount, baseTest };
    });
    if (!outcome) return;
    if (outcome.grantedBase) {
      console.log(JSON.stringify({ type: "plan_month_granted", owner: s.user_id, subscription: s.id, periodStart: start, credits: outcome.baseAmount, test: outcome.baseTest }));
    }
    if (credits.isMonthlyCovered?.(s.user_id)) await credits.applyAllowances(s.user_id).catch(() => {});
    this.onPlan?.(s.user_id);
  }

  /** What is left of a plan month, in camelRun's units: its lot's remaining, as camelRun keeps it (the first paid credit spent, by AI and spends alike; AI takes the day's free amount before it). */
  private async leftover(month: MonthRow, user?: EndUser): Promise<number> {
    const person = user ?? await this.options.credits.get(month.owner);
    const base = monthKey(month);
    const upgrade = upgradeKey(month.subscription, month.period_start.toISOString());
    return lotsOf(person).reduce((sum, lot) => sum + (lot.key === base || lot.key === upgrade ? lot.remaining : 0), 0);
  }

  /** A plan that ended (its entitlement's ends_at passed): what is left of its last month taken away, once. */
  private async endPlan(row: PurchaseRow): Promise<void> {
    if (row.ended_at) return;
    this.hold(row.product);
    await this.verifyLeaseHeld();
    const { db } = this.options;
    const endedMonths = await transaction(db, async (sql) => {
      await this.assertLeaseInTx(sql, "lease lost before ending plan");
      const { rows: [current] } = await sql.query<PurchaseRow>(
        "select * from credit_purchases where entitlement = $1 for update",
        [row.entitlement],
      );
      if (!current || current.ended_at || current.deleted) return null;
      // Match the ending entitlement first (so an ended Plus entitlement during an upgrade never expires Pro's month),
      // falling back to legacy rows without `entitlement`.
      const { rows } = current.subscription
        ? await sql.query<MonthRow>(
            `select * from credit_plan_months where owner = $1
             and (entitlement = $2 or (entitlement is null and subscription = $3))
             and granted_at is not null and expired_at is null for update`,
            [current.owner, current.entitlement, current.subscription],
          )
        : await sql.query<MonthRow>(
            `select * from credit_plan_months where owner = $1
             and (entitlement = $2 or (entitlement is null and period_start < $3))
             and granted_at is not null and expired_at is null for update`,
            [current.owner, current.entitlement, current.ends_at],
          );
      for (const month of rows) {
        await sql.query("update credit_plan_months set expired_at = now() where subscription = $1 and period_start = $2 and expired_at is null", [month.subscription, month.period_start]);
      }
      await sql.query("update credit_purchases set ended_at = now() where entitlement = $1 and ended_at is null", [current.entitlement]);
      return rows.length;
    });
    if (endedMonths === null) return;
    row.ended_at = new Date();
    console.log(JSON.stringify({ type: "plan_ended", owner: row.owner, entitlement: row.entitlement, months: endedMonths, test: row.test }));
    if (this.options.credits.isMonthlyCovered?.(row.owner)) await this.options.credits.applyAllowances(row.owner).catch(() => {});
    this.onPlan?.(row.owner);
  }

  /**
   * A refund (Discord deleted the entitlement): what was granted for it taken back (key `discord-refund:<entitlement>`),
   * a pack's credits or a plan's months not yet ended, at most what camelRun lets a refund take (the balance calls in
   * flight don't hold). What it couldn't take (spent already) is owed: recorded (`unrecovered`), logged, and taken with a
   * negative adjustment (key `discord-refund-debt:<entitlement>`; camelRun checks no balance for one), so the balance
   * goes below zero and the person's next purchase repays it first. A pack never granted takes nothing.
   *
   * Serializes against `grantPack`/`grantMonth` via `credit_purchases FOR UPDATE` inside one transaction with lease
   * validation so a refund can never observe an uncommitted grant or race a stale grant holder.
   */
  private async clawback(row: PurchaseRow): Promise<void> {
    if (row.clawed_back_at) return;
    await this.verifyLeaseHeld();
    const { db, credits } = this.options;
    const result = await transaction(db, async (sql) => {
      await this.assertLeaseInTx(sql, "lease lost before purchase clawback");
      const { rows: [current] } = await sql.query<PurchaseRow & { unrecovered?: string | null }>(
        "select * from credit_purchases where entitlement = $1 for update",
        [row.entitlement],
      );
      if (!current || !current.deleted || current.clawed_back_at) return null;
      let months: MonthRow[] = [];
      let total = 0;
      if (isPlanProduct(current.product)) {
        const { rows } = current.subscription
          ? await sql.query<MonthRow>(
              `select * from credit_plan_months where owner = $1
               and (entitlement = $2 or (entitlement is null and subscription = $3))
               and granted_at is not null and expired_at is null for update`,
              [current.owner, current.entitlement, current.subscription],
            )
          : await sql.query<MonthRow>(
              `select * from credit_plan_months where owner = $1 and entitlement = $2
               and granted_at is not null and expired_at is null for update`,
              [current.owner, current.entitlement],
            );
        months = rows;
        total = months.reduce((sum, month) => sum + microOfCredits(month.credits), 0);
      } else if (current.granted_at) {
        total = microOfCredits(current.credits ?? PRODUCT_CREDITS[current.product]);
      }
      let amount = current.clawback !== null ? Number(current.clawback) : total;
      let owed = Number(current.unrecovered ?? 0);
      if (current.clawback === null) {
        await sql.query(
          "update credit_purchases set clawback = $2 where entitlement = $1 and clawback is null and clawed_back_at is null",
          [current.entitlement, amount],
        );
      }
      const product = isPlanProduct(current.product) ? tierLimits(tierOfProduct(current.product)).name : `${current.credits ?? PRODUCT_CREDITS[current.product]} credits`;
      const lotMonth = months.find(month => month.lot);
      const upgrade = lotMonth && current.product === "pro" ? upgradeKey(lotMonth.subscription, lotMonth.period_start.toISOString()) : null;
      // An upgraded period has two grants. Refund each named lot before taking unrelated pack credits.
      const upgradeAmount = upgrade ? Number((await sql.query(
        "select amount from end_user_lots where tenant = $1 and end_user = $2 and key = $3",
        [LOCAL_CREDIT_TENANT, current.owner, `entry:${upgrade}`])).rows[0]?.amount ?? 0) : 0;
      const refund = (part: number, key: string, lot?: string) => credits.refund(current.owner, {
        amount: part, key, reference: `Refunded in Discord: ${product}`, description: `Refunded in Discord: ${product}`,
        metadata: { entitlement: current.entitlement, product: current.product, test: current.test }, ...(lot ? { lot } : {}),
      }, sql);
      for (let attempt = 0; amount > 0; attempt++) {
        const first = Math.min(amount, upgradeAmount);
        let refunded = 0;
        let available: number | undefined;
        if (first && upgrade) {
          const posted = await refund(first, `discord-refund-upgrade:${current.entitlement}`, upgrade);
          if ("entry" in posted) refunded = first;
          else available = posted.refundable;
        }
        if (available === undefined && amount > refunded) {
          const posted = await refund(amount - refunded, `discord-refund:${current.entitlement}`, lotMonth && monthKey(lotMonth));
          if (!("entry" in posted)) available = posted.refundable;
        }
        if (available === undefined) break;
        if (attempt >= 2) throw new Error(`camelRun refused the refund of ${current.entitlement} three times (refundable ${available})`);
        // Less there than was granted: take what there is (camelRun took nothing, so the key is still free); the rest is owed.
        const less = Math.min(amount, refunded + available);
        owed += amount - less;
        amount = less;
        await sql.query("update credit_purchases set clawback = $2, unrecovered = $3 where entitlement = $1", [current.entitlement, amount, owed]);
      }
      if (owed > 0) {
        await credits.adjust(current.owner, {
          amount: -owed, key: `discord-refund-debt:${current.entitlement}`, reference: `Refunded in Discord: ${product}, credits already spent`,
          metadata: { entitlement: current.entitlement, product: current.product, test: current.test, owed: true },
        }, sql);
      }
      await sql.query(
        `update credit_purchases set clawback = $2, clawed_back_at = now(), clawed_back = $2, unrecovered = $3,
           ended_at = case when product in ('plan', 'pro') then coalesce(ended_at, now()) end
         where entitlement = $1 and clawed_back_at is null`,
        [current.entitlement, amount, owed],
      );
      for (const month of months) {
        await sql.query("update credit_plan_months set expired = 0, expired_at = now(), clawed_back = true where subscription = $1 and period_start = $2 and expired_at is null", [month.subscription, month.period_start]);
      }
      return { current, amount, owed };
    });
    if (!result) return;
    const { current, amount, owed } = result;
    row.clawed_back_at = new Date();
    const line = { type: "purchase_refunded", owner: current.owner, entitlement: current.entitlement, product: current.product, test: current.test, credits: amount / CREDIT_MICRO_USD, unrecovered: owed / CREDIT_MICRO_USD };
    if (owed > 0) console.error(JSON.stringify({ ...line, reason: "the balance had less than was granted: the rest was spent, and is owed (the balance is below zero until a purchase repays it)" }));
    else console.log(JSON.stringify(line));
    if (isPlanProduct(current.product)) {
      if (credits.isMonthlyCovered?.(current.owner)) await credits.applyAllowances(current.owner).catch(() => {});
      this.onPlan?.(current.owner);
    }
  }

  /** One bounded, read-only Discord entitlement page for support; no event processing or grants. */
  async customerEntitlements(owner: string, limit: number): Promise<Entitlement[]> {
    if (!/^[0-9]{17,20}$/.test(owner) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Exact Discord user id and limit 1–100 required");
    const rows = await this.options.rest.get<Entitlement[]>(`/applications/${this.applicationId}/entitlements`, {
      query: { user_id: owner, sku_ids: [...this.skus.product.keys()].join(","), exclude_deleted: false, limit },
    });
    return rows.filter(e => e.user_id === owner && e.application_id === this.applicationId && this.skus.product.has(e.sku_id)).slice(0, limit).map(e => ({
      id: e.id, sku_id: e.sku_id, type: e.type, deleted: e.deleted === true, consumed: e.consumed === true,
      starts_at: e.starts_at ?? null, ends_at: e.ends_at ?? null,
    }));
  }

  /** Support repair of one verified purchase. Never accepts an amount, period or caller-supplied entitlement. */
  async reconcilePurchase(owner: string, id: string): Promise<{ entitlement: string; product: CreditProduct }> {
    const result = await this.exclusive(() => this.repairPurchase(owner, id));
    if (!result) throw new Error("Purchases are busy on another request or background round; retry the same entitlement");
    return result;
  }

  private async repairPurchase(owner: string, id: string): Promise<{ entitlement: string; product: CreditProduct }> {
    const fail = (message: string): never => { throw new Error(message); };
    if (!/^[0-9]{17,20}$/.test(owner) || !/^[0-9]{17,20}$/.test(id)) fail("Exact Discord user and entitlement ids required");
    const e = await this.options.rest.get<Entitlement>(`/applications/${this.applicationId}/entitlements/${id}`);
    const product = this.skus.product.get(e.sku_id);
    if (!product || e.id !== id || e.user_id !== owner || e.application_id !== this.applicationId || ![1, 4, 8].includes(e.type)) throw new Error("Entitlement does not match this user, application or purchase SKU");
    // Discord migrated subscription entitlements from APPLICATION_SUBSCRIPTION (8) to PURCHASE (1) in 2024.
    // SKU type and the matching live subscription below decide plan eligibility, not entitlement type alone.
    // https://docs.discord.com/developers/change-log#premium-apps-entitlement-migration-and-new-subscription-api
    if ((isPlanProduct(product) ? ![1, 4, 8].includes(e.type) : ![1, 4].includes(e.type))) fail("Entitlement type does not match the product");
    if (e.deleted || (e.ends_at && (!Number.isFinite(Date.parse(e.ends_at)) || Date.parse(e.ends_at) <= Date.now()))
      || (e.starts_at && (!Number.isFinite(Date.parse(e.starts_at)) || Date.parse(e.starts_at) > Date.now()))) fail("Entitlement is revoked, expired or not started");
    const { rows: [known] } = await this.options.db.query("select * from credit_purchases where entitlement = $1", [id]);
    if (known?.provider && known.provider !== "discord") fail("Only Discord purchases can be reconciled here");
    if (known && (known.owner !== owner || known.sku !== e.sku_id || known.product !== product || known.type !== e.type || known.deleted || known.clawed_back_at || known.ended_at)) fail("Recorded entitlement is mismatched, revoked or ended");
    if (e.consumed && !known?.granted_at && !isPlanProduct(product)) fail("Consumed entitlement has no confirmed local grant; manual investigation required");
    let subscription: Subscription | undefined;
    if (isPlanProduct(product)) {
      const matching = (await this.subscriptions(owner, product)).filter(s => s.entitlement_ids?.includes(id) && (!e.subscription_id || s.id === e.subscription_id));
      if (matching.length !== 1) fail("Plan must match exactly one live Discord subscription");
      subscription = matching[0]!;
      if (this.subscriptionProduct(subscription) !== product) fail("Use the entitlement for the subscription's current plan");
      const end = subscription.current_period_end ? Date.parse(subscription.current_period_end) : NaN;
      const start = Date.parse(subscription.current_period_start);
      if (!/^[0-9]{17,20}$/.test(subscription.id) || subscription.user_id !== owner || !subscription.sku_ids.includes(e.sku_id)
        || !subscription.entitlement_ids?.includes(id) || ![0, 2].includes(subscription.status)
        || !Number.isFinite(start) || start > Date.now() || !(end > Date.now() + 60_000) || end <= start
        || (e.ends_at && end > Date.parse(e.ends_at))) fail("Subscription is mismatched, inactive or its period has expired");
      const { rows: periods } = await this.options.db.query("select owner, expired_at, clawed_back from credit_plan_months where subscription = $1 and period_start = $2", [subscription.id, new Date(start)]);
      if (periods.some(row => row.owner !== owner || row.expired_at || row.clawed_back)) fail("Recorded period is mismatched, expired or revoked");
      const { rows: subscriptions } = await this.options.db.query("select owner from credit_subscriptions where subscription = $1", [subscription.id]);
      if (subscriptions.some(row => row.owner !== owner) || (known?.subscription && known.subscription !== subscription.id)) fail("Recorded subscription does not match");
    }
    await this.checkSkus(true);
    this.hold(product!);
    await this.verifyLeaseHeld();
    const row = await this.record(e, product!);
    if (row.deleted || row.clawed_back_at || row.ended_at || row.owner !== owner || row.sku !== e.sku_id) fail("Recorded entitlement changed or was revoked during verification");
    if (subscription && isPlanProduct(product)) {
      await this.recordSubscription({ ...subscription, entitlement_ids: [id] }, product);
      await this.grantMonth(subscription, row, product, new Date(subscription.current_period_start).toISOString(), new Date(subscription.current_period_end!).toISOString());
    }
    else { await this.grantPack(row); await this.consume(row); }
    return { entitlement: id, product };
  }

  /**
   * Discord's lists against ours: our confirmed SKUs' entitlements, deleted ones too (packs bought in the window, since
   * Discord never refunds a pack; plans all), each handled as its event would be. A live plan whose month is over has its
   * subscription read. Events handled a month ago go.
   */
  async reconcile(): Promise<void> {
    await this.verifyLeaseHeld();
    const configured = this.configuredProducts().filter(product => this.confirmed.has(product));
    const packs = configured.filter(product => !isPlanProduct(product)).map(product => this.skus.sku[product]!);
    const plans = configured.filter(isPlanProduct).map(product => this.skus.sku[product]!);
    const listed = [
      ...packs.length ? await this.list(packs, snowflakeAt(Date.now() - (this.options.packWindowDays ?? 31) * DAY_MS)) : [],
      ...plans.length ? await this.list(plans, "0") : [],
    ];
    await this.verifyLeaseHeld();
    let failed = 0;
    for (const e of listed) {
      await this.verifyLeaseHeld();
      await this.entitlement(e).catch(error => {
        if (error instanceof PurchasesLeaseLostError) throw error;
        failed++;
        console.error(JSON.stringify({ type: "purchase_reconcile_failed", entitlement: e.id, error: clip(error) }));
      });
    }
    await this.verifyLeaseHeld();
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

  async tierInTransaction(owner: string, sql: Db | Sql) {
    const plan = await activeDiscordPlan(sql, owner);
    return plan ? tierOfProduct(plan.product) : "free";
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
    const plan = await activeDiscordPlan(db, owner);
    if (!plan) return { credits: signedCreditsOf(user.balance), plan: null };
    const ending = plan.status === ENDING;
    const endsAt = plan.ends_at;
    const provider = plan.provider === "stripe" ? "stripe" : "discord";
    const { rows: months } = await db.query<MonthRow>(`select * from credit_plan_months where owner = $1 and provider = $2
      and (entitlement = $3 or (subscription = $4 and coalesce(tier, 'plus') = $5) or ($2 = 'stripe' and subscription = $4))
      and granted_at is not null and expired_at is null order by period_start desc`,
    [owner, provider, plan.entitlement, plan.subscription, tierOfProduct(plan.product)]);
    const month = months[0];
    // A Stripe upgrade adds its own lot to the same period: what is left counts every lot of the latest period.
    const current = provider === "stripe" && month
      ? months.filter(m => m.subscription === month.subscription && m.period_end?.getTime() === month.period_end?.getTime())
      : month ? [month] : [];
    let left = 0;
    for (const m of current) left += await this.leftover(m, user);
    return {
      credits: signedCreditsOf(user.balance),
      plan: {
        tier: tierOfProduct(plan.product), provider,
        left: month ? creditsOf(left) : 0,
        renewsAt: endsAt || ending ? null : (plan.period_end ?? month?.period_end)?.toISOString() ?? null,
        endsAt: endsAt?.toISOString() ?? (ending ? (plan.period_end ?? month?.period_end)?.toISOString() ?? null : null),
      },
    };
  }

  /**
   * Take `credits` from a person's balance, once per key (key as given; the same key again answers true and takes
   * nothing more). It is a camelRun spend (the soonest expiring credits first: a Plus month's before packs'; straight from the balance, as it is not AI), refused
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
      if ((!(error instanceof CamelRunError) && !(error instanceof LocalCreditError)) || error.status !== 409 || error.code !== "IDEMPOTENCY_CONFLICT") throw error;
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
      from credit_purchases where product not in ('plan', 'pro') and granted_at is not null and ${window} group by 1, 2, 3, 4`, params),
    db.query(`select to_char((granted_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test, ${TEAM_SQL("owner")} as team, coalesce(tier, 'plus') as tier, count(*) filter (where first)::int as starts, count(*) filter (where not first)::int as renewals, coalesce(sum(credits), 0)::int as credits
      from (select *, row_number() over (partition by subscription order by period_start) = 1 as first from credit_plan_months) m
      where granted_at is not null and ${window} group by 1, 2, 3, 4`, params),
    db.query(`select to_char((expired_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test or ${TEAM_SQL("owner")} as apart, count(*)::int as n, coalesce(sum(expired), 0)::bigint as micro
      from credit_plan_months where expired_at is not null and not clawed_back and (expired_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int group by 1, 2`, params),
    db.query(`select to_char((clawed_back_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, test or ${TEAM_SQL("owner")} as apart, count(*)::int as n, coalesce(sum(clawed_back), 0)::bigint as micro, coalesce(sum(unrecovered), 0)::bigint as unrecovered
      from credit_purchases where clawed_back_at is not null and (clawed_back_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int group by 1, 2`, params),
    db.query(`select to_char((spent_at at time zone 'utc')::date, 'YYYY-MM-DD') as day, count(*)::int as n, coalesce(sum(credits), 0)::int as credits
      from credit_spends where (spent_at at time zone 'utc')::date > (now() at time zone 'utc')::date - $2::int and not ${TEAM_SQL("owner")} group by 1`, params),
    db.query(`select
      (select count(*)::int from credit_purchases where product in ('plan', 'pro') and not test and not ${TEAM_SQL("owner")} and not deleted and ended_at is null and (ends_at is null or ends_at > now())) as live_plans,
      (select count(*)::int from credit_events where done_at is null) as events_waiting,
      (select count(*)::int from credit_events where done_at is null and tries > 0) as events_failing,
      (select error from credit_events where done_at is null and tries > 0 order by id desc limit 1) as event_error,
      (select count(*)::int from credit_purchases where granted_at is not null and consumed_at is null and not deleted and provider = 'discord' and product not in ('plan', 'pro')) as unconsumed,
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
    add(row.day, "gross_usd", (row.starts + row.renewals) * LIST_PRICE_USD[row.tier === "pro" ? "pro" : "plan"]);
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
