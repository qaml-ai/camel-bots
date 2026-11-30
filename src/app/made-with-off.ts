/**
 * No "Made with camelAI" line on a bot's About me, for people who pay (docs/paid-credits.md; the line is
 * src/shared/made-with.ts). Only while paid credits are on (CREDIT_SKUS: node.ts makes this with the node's
 * PaidCredits). Founders' bots always go without the line.
 *
 * - **Who goes without it.** Plus covers up to three bots and Pro covers all bots. A covered bot keeps its
 *   place in `plan_at`. Switching off another bot costs MADE_WITH_OFF_CREDITS (100) for each
 *   MADE_WITH_OFF_DAYS (30) days, through PaidCredits.spend with the key
 *   `made-with:<bot>:<period start ISO>`, so each period is paid once however often it's asked (a second click, a
 *   retry after no answer: the start is kept first, in `renewing_from`). With the plan, a bot switched off takes one of
 *   its places while one is free; past that it's paid for as without the plan. Places are taken under a lock per
 *   person, so two clicks can't both take the last. src/discord/made-with-off.ts is the rule as both apps read it.
 * - **A plan that starts** fills its places: first with bots already switched off and paid for (the longest off
 *   first; their paid days stay, and nothing is charged while they keep the place), then with the person's live bots
 *   that still show the line, the ones in the most servers first (the newest on a tie). A Pro upgrade also fills
 *   the remaining places. A downgrade to Plus keeps the three longest off. **A plan that ends** frees them: a bot with paid
 *   days left keeps them and renews from credits at their end; one without gets the line back.
 * - **Renewal.** A round every few minutes, on whichever node holds the `credits:made-with` lease (as owner notices
 *   and the watcher do), renews each switched-off bot RENEW_LEAD before its period ends: with the plan and a place
 *   (its own, or a free one it takes), nothing is charged and it stays without the line; otherwise the next 30 days
 *   are spent for; too few credits, and it's switched back on, the line comes back, and its Settings say why.
 *   Switching it back on frees its place and stops renewing, without a refund: switching it off again before the paid
 *   period ends costs nothing.
 * - **The plan.** Wallets are read when a bot's page asks (view), when a purchase says (refreshOwner: the plan's
 *   gateway events and reconciler can call it), once a day for everyone with a bot whose About me shows (a look on
 *   Camel's app, or an own app), and again whenever a plan's renewal or end has come. What they said is kept
 *   (made_with_owners), so Discord's side reads it without asking camelRun, with a start's or end's places in the same
 *   transaction under a lock per person (an answer older than one kept is let go). A plan that began or ended re-sends
 *   all the person's bots. Only clicks and the rounds' renewals charge; a renewal pays only for a bot still due.
 * - **Applying.** A change re-sends what Discord shows, by the paths a save takes: on Camel's app the bot's servers are
 *   queued (queueBotGuilds; the ServerProfiles worker sends them, with its batches, debounce, rate limits and
 *   retries); an own app's About me is sent at once (DiscordApps.matchMadeWith), one app at a time, and when its token
 *   doesn't work or Discord doesn't answer, it's marked (`app_due`) and tried each round once the app is ready again.
 * - **The About me line test** (src/discord/bio-test.ts): a bot without the line is out of it (ServerProfiles.desired).
 */
import { tierLimits, type PaidTier } from "../shared/tiers.ts";
import { hasTransferSchema } from "./transfer-schema.ts";
import { LOCAL_CREDIT_TENANT } from "./local-end-user-credits.ts";
import { FOUNDER_IDS, FOUNDERS_SQL, isFounder } from "./founders.ts";
import { LINE_OFF_SQL } from "../discord/made-with-off.ts";
import { ApiError } from "../api/http.ts";
import { transaction, type Db, type Sql } from "../db.ts";
import { queueBotGuilds, type DiscordApps } from "../discord/index.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { CREDIT_MICRO_USD, MADE_WITH_OFF_CREDITS, MADE_WITH_OFF_DAYS, MADE_WITH_PLAN_BOTS, madeWithLimitForTier, microOfCredits, storeUrl, type PaidCredits, type Wallet } from "./credit-skus.ts";

/** The lease one node holds to run the rounds. */
export const MADE_WITH_ACTOR = "credits:made-with";
/** How long before a paid period ends it is renewed, so the line never shows between two periods. */
export const RENEW_LEAD_MS = 30 * 60_000;
/** Once a plan's renewal or end has come, how often its holder's wallet is read until it says what happened. */
const PLAN_RECHECK_MINUTES = 10;
/** How often the wallet of everyone with a bot whose About me shows is read (a plan bought without refreshOwner). */
const OWNER_RECHECK_HOURS = 24;
/** How long a page waits for a wallet before going by what was last read. */
const VIEW_WALLET_MS = 3_000;
/**
 * How long a spend's kept start (`renewing_from`) counts as a spend under way, which keeps its bot out of the plan's
 * places. An older one is a spend whose answer was lost: its bot can take a place, and the start (its key) stays, so
 * the renewal round can look up the original debit and settle it.
 */
export const SPEND_UNDER_WAY_MS = 5 * 60_000;

/**
 * Why a bot's line shows or not: `plan`, a bot the owner's subscription covers; `paid`, switched off and paid for;
 * `short`, back on since a renewal found too few credits; `paying`, on, with a payment for it still going through
 * (SPEND_UNDER_WAY_MS; off would ask again with its key, and once it's older a free place in the plan can take it);
 * `shown`, on.
 */
export type MadeWithWhy = "plan" | "paid" | "shown" | "short" | "paying";

/** A bot's line as its Settings show it (the API's `madeWith`). */
export interface MadeWithView {
  shown: boolean;
  why: MadeWithWhy;
  /** `paid`: when the paid period ends (it renews from credits before then); `shown`: a paid period still running, so switching off again is free until then. Else null. */
  until: string | null;
  /** Covered bots and the plan's allowance. Pro has an unlimited allowance (`of: null`). */
  plan: { used: number; of: number | null } | null;
  /**
   * What switching the line off costs now, in credits, by the checks set() makes (viewOf): 0 with a free place in the
   * plan (none while a payment for it is going through) or paid days left, or when it's off already; else a period's.
   * The page shows it and sends it back as `expect`.
   */
  price: MadeWithPrice;
  /** Where to buy credits or the plan. */
  storeUrl: string;
}

/**
 * Switching off past what the plan covers (or without it), and too few credits for the first 30 days: nothing was
 * taken. `planFull`: the person has the plan and its places are all taken (the words say so).
 */
export class MadeWithCreditsShort extends Error {
  readonly credits: number;
  readonly storeUrl: string;
  constructor(credits: number, store: string, planFull = false) {
    super(planFull
      ? `camelBot Plus covers ${MADE_WITH_PLAN_BOTS} bots, and all ${MADE_WITH_PLAN_BOTS} are in use. Turning off “Made with camelAI” on this one costs ${MADE_WITH_OFF_CREDITS} credits for ${MADE_WITH_OFF_DAYS} days, and you have ${credits}. Get more credits in our store: ${store}`
      : `Turning off “Made with camelAI” costs ${MADE_WITH_OFF_CREDITS} credits for ${MADE_WITH_OFF_DAYS} days, and you have ${credits}. Get more credits, or camelBot Plus, in our store: ${store}`);
    this.name = "MadeWithCreditsShort";
    this.credits = credits;
    this.storeUrl = store;
  }
}

/** What switching a bot off costs now, in credits: free (a place in the plan, or paid days left) or a period's price. */
export type MadeWithPrice = 0 | typeof MADE_WITH_OFF_CREDITS;

/**
 * A switch-off whose price isn't the one its page showed (`expect`; the plan started or ended, or another tab took
 * the last place, since it loaded): nothing was charged or changed. `price` is what it costs now; the words say it.
 */
export class MadeWithPriceChanged extends Error {
  readonly price: MadeWithPrice;
  constructor(price: MadeWithPrice, why: "plan" | "paid" | null, tier: PaidTier = "plus") {
    super(why === "plan" ? `This changed since the page loaded. It's free now with ${tierLimits(tier).name}.`
      : why === "paid" ? "This changed since the page loaded. It's free now, for the days already paid."
      : `This changed since the page loaded. It now costs ${MADE_WITH_OFF_CREDITS} credits every ${MADE_WITH_OFF_DAYS} days. Turn it off again to pay.`);
    this.name = "MadeWithPriceChanged";
    this.price = price;
  }
}

export interface MadeWithOffOptions {
  db: Db;
  paidCredits: PaidCredits;
  /** The node's leases: one node runs the rounds (start). Without it (tests), round is called directly. */
  ownership?: Ownership;
  /** Own apps' About me; absent when own apps are off. */
  apps?: Pick<DiscordApps, "matchMadeWith">;
  /** How often a round runs (5 minutes). */
  intervalMs?: number;
  /** The most owners, renewals and own apps a round takes, each (20). */
  batch?: number;
}

export interface MadeWithRound { owners: number; renewed: number; short: number; apps: number }
/** What a round would do now (preview, src/app/money-tick.ts): credits are US cents. */
export interface MadeWithPreview {
  /** Owners whose wallet it reads again (its batch). */
  ownersToCheck: number;
  /** Renewals due (its batch): the plan covers, charged MADE_WITH_OFF_CREDITS each, or too short (the line comes back). */
  renewalsDue: number; plan: number; wouldCharge: number; wouldChargeCredits: number; wouldRevert: number;
  /** Own apps whose About me is still to send. */
  appsDue: number;
}

/** A bot's row, with `spending`: a payment for it under way (its kept start under SPEND_UNDER_WAY_MS old), as #takePlace decides. */
interface OffRow { off: boolean; paid_through: Date | null; short_at: Date | null; plan_at: Date | null; spending: boolean }

/** A person's wallet as just read, and whether they have the plan as kept (made_with_owners): what decisions go by. */
interface OwnerState { wallet: Wallet; tier: PaidTier | null }

const spendKey = (bot: string, start: Date) => `made-with:${bot}:${start.toISOString()}`;

/**
 * The person's lock for the rest of a transaction: whatever keeps or changes their plan's places takes it (a plan's
 * start or end, a place taken), so those never interleave.
 */
const planLock = "hashtext('made-with-plan:' || $1)";
export const lockMadeWithOwner = (sql: Sql, owner: string) => sql.query(`select pg_advisory_xact_lock(${planLock})`, [owner]);
export const tryLockMadeWithOwner = async (sql: Sql, owner: string): Promise<boolean> =>
  (await sql.query(`select pg_try_advisory_xact_lock(${planLock}) as locked`, [owner])).rows[0].locked;

/** SQL for whether the recipient's stored plan covers one more bot, before the ownership swap. */
const eligibleForPlan = (bot: string) => `exists (select 1 from bot_releases r join discord_bots d using (bot)
  where r.bot = ${bot} and (d.app is not null or exists (select 1 from bot_profiles p where p.bot = r.bot)))`;
const storedTier = "coalesce(to_jsonb(o)->>'tier', case when o.plan then 'plus' else null end)";
const transferPlanHasPlace = (bot: string, recipient: string) => `exists (select 1 from made_with_owners o where o.owner = ${recipient} and o.plan
  and ${eligibleForPlan(bot)}
  and (${storedTier} = 'pro' or (select count(*) from made_with_off m join app_bots owned using (bot)
    where owned.owner = ${recipient} and m.off and m.plan_at is not null) < ${MADE_WITH_PLAN_BOTS}))`;

/** SQL for a currently hidden line that will show again if this recipient accepts. */
export const transferMadeWithReturns = (bot: string, recipient: string) =>
  `(${recipient} <> all(${FOUNDERS_SQL}) and ${LINE_OFF_SQL(bot, `(select owner from app_bots where bot = ${bot})`)} and not ${transferPlanHasPlace(bot, recipient)}
    and not exists (select 1 from made_with_off paid where paid.bot = ${bot} and paid.off and paid.paid_through > now()))`;

/** Called before the ownership swap, with both owners' plan locks held. A new payer must explicitly turn the line off before credits can renew it. */
export async function transferMadeWith(sql: Sql, bot: string, owner: string) {
  const { rows: [plan] } = await sql.query<{ covers: boolean }>(`select ${transferPlanHasPlace("$1", "$2")} as covers`, [bot, owner]);
  if (plan.covers) {
    await sql.query(`insert into made_with_off (bot, off, plan_at, off_at, renew_from_credits) values ($1, true, now(), now(), false)
      on conflict (bot) do update set off = true, plan_at = now(), off_at = now(), renew_from_credits = false, short_at = null, updated_at = now()`, [bot]);
  } else {
    await sql.query(`update made_with_off set off = off and coalesce(paid_through > now(), false), plan_at = null,
      renew_from_credits = false, short_at = null, updated_at = now() where bot = $1`, [bot]);
  }
}

export class MadeWithOff {
  readonly #options: MadeWithOffOptions;
  #claim?: Claim;
  #timer?: ReturnType<typeof setInterval>;
  #running?: Promise<MadeWithRound | undefined>;
  /** Wallets being read again at a purchase's word (refreshOwner), which a drain waits for. */
  readonly #refreshing = new Set<Promise<unknown>>();
  /** Stopped (a drain): no round starts; the one under way finishes (settled). */
  #stopped = false;

  constructor(options: MadeWithOffOptions) {
    this.#options = options;
  }

  get #db(): Db { return this.#options.db; }
  /** A click or a scheduled renewal may have read its owner before a transfer. Check again at the write. */
  #asOwner<T>(owner: string, bot: string, work: (sql: Sql) => Promise<T>) {
    return transaction(this.#db, async sql => {
      if (!(await sql.query("select 1 from app_bots where bot = $1 and owner = $2 for share", [bot, owner])).rowCount)
        throw new ApiError(403, "owner_only", "Only the current owner can change the Made with camelAI setting.");
      return work(sql);
    });
  }
  get #store(): string { return storeUrl(this.#options.paidCredits.applicationId); }

  start(): void {
    this.#stopped = false;
    this.#timer ??= setInterval(() => void this.run(), this.#options.intervalMs ?? 5 * 60_000);
    this.#timer.unref();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    this.#timer = undefined;
  }

  /** Once the round and the wallet reads under way (if any) are over: a drain waits for them. */
  async settled(): Promise<void> {
    await Promise.allSettled([this.#running, ...this.#refreshing]);
  }

  /** One round, when this node holds (or can take) the lease; undefined when another node does, it failed, or it's stopped. */
  run(): Promise<MadeWithRound | undefined> {
    if (this.#stopped) return this.#running ?? Promise.resolve(undefined);
    return this.#running ??= (async () => {
      const { ownership } = this.#options;
      if (ownership && (!this.#claim || !ownership.holds(this.#claim))) {
        const taken = await ownership.acquire(MADE_WITH_ACTOR);
        if (!("claim" in taken)) return undefined;
        this.#claim = taken.claim;
      }
      return await this.round();
    })().catch(error => {
      console.error(JSON.stringify({ type: "made_with_round_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.#running = undefined; });
  }

  /** Owners whose wallet a round reads again (plans due a look), and the switched-off bots whose paid period ends within RENEW_LEAD. */
  readonly #ownersDueSql = `
        select o.owner from (
          select b.owner from app_bots b join discord_bots d using (bot)
          where d.app is not null or exists (select 1 from bot_profiles p where p.bot = b.bot)
          union select owner from made_with_owners where plan) o
        left join made_with_owners m on m.owner = o.owner
        where m.owner is null or m.checked_at < now() - make_interval(hours => $2)
          or (m.plan and (m.plan_through is null or m.plan_through < now() + make_interval(secs => $3)) and m.checked_at < now() - make_interval(mins => $4))
        order by m.checked_at nulls first, o.owner limit $1`;
  /** Renewals due ($1 batch, $2 lead seconds, $5 founders). A received bot renews from credits only once its new owner opts in. */
  #renewalsDueSql(transfers: boolean): string {
    return `
        select m.bot, b.owner from made_with_off m join app_bots b using (bot)
        where b.owner <> all($5::text[]) and m.off ${transfers ? "and m.renew_from_credits" : ""} and (m.paid_through is null or m.paid_through < now() + make_interval(secs => $2))
          and not (m.plan_at is not null and exists (select 1 from made_with_owners o where o.owner = b.owner and o.plan))
        order by m.paid_through nulls first limit $1`;
  }

  /**
   * What a round would do now, reading through `db` (plain reads only) and writing nothing: the owners whose wallets it
   * reads again, and of the renewals due (its batch), those the plan would cover (as last kept in made_with_owners: the
   * round reads the wallet again), those it would charge MADE_WITH_OFF_CREDITS from the owner's balance (end_users, due
   * lots left out, as credits.remaining reads it) and those too short, switched back on with the line. And own apps
   * with an About me still to send.
   */
  async preview(db: Db): Promise<MadeWithPreview> {
    const batch = this.#options.batch ?? 20;
    const { rows: owners } = await db.query<{ owner: string }>(this.#ownersDueSql, [batch, OWNER_RECHECK_HOURS, RENEW_LEAD_MS / 1000, PLAN_RECHECK_MINUTES]);
    const { rows: due } = await db.query<{ bot: string; owner: string; tier: PaidTier | null; plan_at: Date | null; places: number; credits: number }>(`
      select d.bot, d.owner, ${storedTier} as tier, m.plan_at,
        (select count(*)::int from made_with_off p join app_bots pb using (bot) where pb.owner = d.owner and p.off and p.plan_at is not null) as places,
        floor(coalesce((select u.balance - least(greatest(0, u.balance), coalesce((select sum(l.remaining) from end_user_lots l where l.tenant = u.tenant and l.end_user = u.id and l.remaining > 0 and l.expires_at <= $3), 0))
          from end_users u where u.tenant = $4 and u.id = d.owner), 0) / ${CREDIT_MICRO_USD})::int as credits
      from (${this.#renewalsDueSql(await hasTransferSchema(db))}) d
      join made_with_off m on m.bot = d.bot
      left join made_with_owners o on o.owner = d.owner`, [batch, RENEW_LEAD_MS / 1000, Date.now(), LOCAL_CREDIT_TENANT, FOUNDER_IDS]);
    const preview: MadeWithPreview = { ownersToCheck: owners.length, renewalsDue: due.length, plan: 0, wouldCharge: 0, wouldChargeCredits: 0, wouldRevert: 0, appsDue: 0 };
    for (const row of due) {
      const limit = madeWithLimitForTier(row.tier ?? "free");
      if (row.tier && (row.plan_at !== null || limit === null || row.places < limit)) preview.plan++;
      else if (row.credits >= MADE_WITH_OFF_CREDITS) { preview.wouldCharge++; preview.wouldChargeCredits += MADE_WITH_OFF_CREDITS; }
      else preview.wouldRevert++;
    }
    const { rows: [{ n }] } = await db.query<{ n: number }>(`
      select count(*)::int as n from made_with_off m join discord_bots d using (bot) join discord_apps a on a.application_id = d.app
      where m.app_due and a.status = 'ready'`);
    preview.appsDue = n;
    return preview;
  }

  /**
   * Plans read again where due, then renewals due, then own apps still to send. Each bot whose line changed is sent
   * once, at the end (even when a step failed).
   */
  async round(): Promise<MadeWithRound> {
    const batch = this.#options.batch ?? 20;
    const changed = new Set<string>();
    const result: MadeWithRound = { owners: 0, renewed: 0, short: 0, apps: 0 };
    let owners: Array<{ owner: string }> = [];
    let due: Array<{ bot: string; owner: string; renewing_from: Date | null }> = [];
    try {
      ({ rows: owners } = await this.#db.query<{ owner: string }>(this.#ownersDueSql, [batch, OWNER_RECHECK_HOURS, RENEW_LEAD_MS / 1000, PLAN_RECHECK_MINUTES]));
      for (const { owner } of owners) {
        try {
          await this.#checkOwner(owner, changed);
          result.owners++;
        } catch (error) {
          console.error(JSON.stringify({ type: "made_with_wallet_failed", owner, error: (error as Error).message }));
        }
      }
      const transfers = await hasTransferSchema(this.#db);
      if (transfers) {
        const expired = await this.#db.query(`update made_with_off set off = false, off_at = null, updated_at = now()
          where not renew_from_credits and off and plan_at is null and paid_through <= now() and renewing_from is null returning bot`);
        for (const row of expired.rows) changed.add(row.bot);
      }
      // A bot the plan covers isn't due while the plan lasts; one switched off past what it covers is, like any other.
      ({ rows: due } = await this.#db.query<(typeof due)[number]>(`
        select m.bot, b.owner, m.renewing_from from made_with_off m join app_bots b using (bot)
        where (m.renewing_from is not null and m.updated_at <= now() - make_interval(secs => $3))
          or (m.renewing_from is null and b.owner <> all($4::text[]) and m.off ${transfers ? "and m.renew_from_credits" : ""} and (m.paid_through is null or m.paid_through < now() + make_interval(secs => $2))
            and not (m.plan_at is not null and exists (select 1 from made_with_owners o where o.owner = b.owner and o.plan)))
        order by m.updated_at limit $1`, [batch, RENEW_LEAD_MS / 1000, SPEND_UNDER_WAY_MS / 1000, FOUNDER_IDS]));
      for (const row of due) {
        try {
          if (row.renewing_from) {
            if (await this.#settleStale(row.owner, row.bot, row.renewing_from)) {
              result.renewed++;
              changed.add(row.bot);
            }
            continue;
          }
          const outcome = await this.#renew(row.owner, row.bot, changed);
          if (outcome === "renewed") result.renewed++;
          if (outcome === "short") result.short++;
        } catch (error) {
          console.error(JSON.stringify({ type: "made_with_renew_failed", bot: row.bot, error: (error as Error).message }));
        }
      }
    } finally {
      await this.apply([...changed]);
    }
    // Own apps still to send (a token that didn't work, Discord not answering): those ready now. A bot no longer under
    // an app has nothing to send there (its old app lost the line when it left).
    await this.#db.query(`update made_with_off m set app_due = false where app_due and not exists (select 1 from discord_bots d where d.bot = m.bot and d.app is not null)`);
    const { rows: apps } = await this.#db.query<{ bot: string; app: string }>(`
      select m.bot, d.app from made_with_off m join discord_bots d using (bot) join discord_apps a on a.application_id = d.app
      where m.app_due and a.status = 'ready' order by m.updated_at limit $1`, [batch]);
    for (const row of apps) if (await this.#sendApp(row.bot, row.app) !== "unreachable") result.apps++;
    // Nothing left to keep: not off, nothing to send, no paid time left, and no note (or one 30 days old). And people
    // with neither bots nor the plan.
    await this.#db.query(`
      delete from made_with_off where not off and not app_due and renewing_from is null and (paid_through is null or paid_through < now())
        and (short_at is null or short_at < now() - make_interval(days => $1))`, [MADE_WITH_OFF_DAYS]);
    await this.#db.query(`delete from made_with_owners o where not o.plan and not exists (select 1 from app_bots b where b.owner = o.owner)`);
    if (owners.length || due.length || apps.length) console.log(JSON.stringify({ type: "metric", name: "made_with_round", ...result, changed: changed.size }));
    return result;
  }

  /**
   * Read a person's wallet again now (a purchase or a refund of the plan, from the code that grants it), and when their
   * plan began or ended, send all their bots again. Their wallet.
   */
  async refreshOwner(owner: string): Promise<Wallet> {
    return (await this.#refresh(owner)).wallet;
  }

  /** refreshOwner, with whether the person has the plan as kept (an answer older than one kept doesn't count). */
  #refresh(owner: string): Promise<OwnerState> {
    const work = (async () => {
      const changed = new Set<string>();
      try {
        return await this.#checkOwner(owner, changed);
      } finally {
        await this.apply([...changed]);
      }
    })();
    this.#refreshing.add(work);
    void work.catch(() => undefined).finally(() => this.#refreshing.delete(work));
    return work;
  }

  /** A bot's line as its Settings show it. Reads its owner's wallet (at most VIEW_WALLET_MS; else what was last read). */
  async view(owner: string, bot: string): Promise<MadeWithView> {
    return (await this.views(owner, [bot])).get(bot)!;
  }

  /** Several bots' views, sharing one bounded wallet read and the count of plan places. */
  async views(owner: string, bots: readonly string[]): Promise<Map<string, MadeWithView>> {
    if (!bots.length) return new Map();
    if (isFounder(owner)) return new Map(bots.map(bot => [bot, {
      shown: false, why: "plan", until: null, plan: { used: 0, of: null }, price: 0, storeUrl: this.#store,
    }]));
    let tier: PaidTier | null;
    try {
      tier = (await Promise.race([
        this.#refresh(owner),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the wallet didn't answer in time")), VIEW_WALLET_MS).unref()),
      ])).tier;
    } catch (error) {
      console.error(JSON.stringify({ type: "made_with_wallet_failed", owner, error: (error as Error).message }));
      tier = (await this.#db.query<{ tier: PaidTier | null }>(`select ${storedTier} as tier from made_with_owners o where owner = $1`, [owner])).rows[0]?.tier ?? null;
    }
    const { rows } = await this.#db.query<OffRow & { bot: string }>(`
      select bot, off, paid_through, short_at, plan_at, coalesce(renewing_from > now() - make_interval(secs => $2), false) as spending
      from made_with_off where bot = any($1)`, [bots, SPEND_UNDER_WAY_MS / 1000]);
    const byBot = new Map(rows.map(row => [row.bot, row]));
    const taken = tier ? await this.#placesTaken(this.#db, owner) : 0;
    return new Map(bots.map(bot => [bot, { ...viewOf(tier, byBot.get(bot) ?? null, taken), storeUrl: this.#store }]));
  }

  /**
   * Switch a bot's line on (`shown`) or off, for its owner (checked by the caller). Off with the plan takes one of the
   * bots it covers while one is free (nothing charged; one it covers already changes nothing); a click that is the
   * first to find the plan started gets its bot the first place. Otherwise off charges the first 30 days now, unless a
   * paid period is still running; too few credits throws MadeWithCreditsShort and changes nothing. On frees its place
   * in the plan and stops renewing; what was paid isn't refunded. `expect`: the price the page showed (0 or 100), when
   * it says: a switch-off that would cost otherwise throws MadeWithPriceChanged and charges or changes nothing (one
   * already off, as asked, is left so). Without it, the price now. What Discord shows is sent again, whatever happened
   * (a plan found starting or ending changes other bots too).
   */
  async set(owner: string, bot: string, shown: boolean, expect?: MadeWithPrice): Promise<void> {
    // A founder's bots never show the line (src/discord/made-with-off.ts): nothing to charge or switch, only re-send.
    if (isFounder(owner)) {
      if (shown) throw new ApiError(409, "made_with_founder", "The founders' bots never show “Made with camelAI”.");
      return this.apply([bot]);
    }
    if (shown) {
      await this.#asOwner(owner, bot, sql => sql.query(`update made_with_off set off = false, plan_at = null, off_at = null, short_at = null, updated_at = now() where bot = $1`, [bot]));
      await this.apply([bot]);
      return;
    }
    const changed = new Set<string>([bot]);
    let failed = true;
    try {
      const state = await this.#checkOwner(owner, changed, bot);
      if (state.tier) {
        const place = await this.#takePlace(owner, bot, { switchOff: true, take: expect !== MADE_WITH_OFF_CREDITS });
        if (place === "free") throw new MadeWithPriceChanged(0, "plan", state.tier);
        if (place === "held" || place === "taken") {
          failed = false;
          return;
        }
      }
      const row = await this.#row(bot);
      if (!(row?.off && row.paid_through && row.paid_through > new Date())) {
        let charged: "paid" | "short" | "not_due";
        if (row?.paid_through && row.paid_through > new Date()) {
          if (expect === MADE_WITH_OFF_CREDITS) throw new MadeWithPriceChanged(0, "paid");
          charged = "not_due";
        } else {
          if (expect === 0) throw new MadeWithPriceChanged(MADE_WITH_OFF_CREDITS, null);
          charged = await this.#charge(owner, bot, { switchOff: true });
        }
        if (charged === "short") {
          const credits = (await this.#options.paidCredits.wallet(owner).catch(() => state.wallet)).credits;
          throw new MadeWithCreditsShort(credits, this.#store, state.tier === "plus" && await this.#placesTaken(this.#db, owner) >= MADE_WITH_PLAN_BOTS);
        }
        // Switched back on within a paid period (or paid meanwhile): off again until its end, at no cost; renewed from then.
        if (charged === "not_due") {
          await this.#asOwner(owner, bot, sql => sql.query(`update made_with_off set off = true, off_at = now(), plan_at = null, short_at = null, updated_at = now() where bot = $1 and paid_through > now()`, [bot]));
        }
      }
      failed = false;
    } finally {
      if (!failed && await hasTransferSchema(this.#db)) {
        await this.#asOwner(owner, bot, sql => sql.query("update made_with_off set renew_from_credits = true where bot = $1 and not renew_from_credits", [bot]));
      }
      await this.apply([...changed]).catch(error => {
        if (!failed) throw error;
        console.error(JSON.stringify({ type: "made_with_apply_failed", bot, error: (error as Error).message }));
      });
    }
  }

  /**
   * Make a switched-off bot (or one being switched off) one of the bots its owner's plan covers, while fewer than
   * MADE_WITH_PLAN_BOTS are: under the person's lock (lockOwner), so two at once can't both take the last place, and
   * only while the plan kept there lasts (one ending at the same time wins or waits). `held`: it was one already;
   * `taken`: it took a free place; `free`: one is free, but `take` was false (its page showed a price), so it took none;
   * `none`: no plan, no place free, or a spend under way for it (SPEND_UNDER_WAY_MS: that spend goes on with its key).
   * `switchOff`: its owner's click; a renewal (false) takes a place only for a bot still switched off, as #charge
   * leaves the switch as it is.
   */
  async #takePlace(owner: string, bot: string, { switchOff, take = true }: { switchOff: boolean; take?: boolean }): Promise<"held" | "taken" | "free" | "none"> {
    return this.#asOwner(owner, bot, async sql => {
      await lockMadeWithOwner(sql, owner);
      const { rows: [kept] } = await sql.query<{ tier: PaidTier | null }>(`select ${storedTier} as tier from made_with_owners o where owner = $1`, [owner]);
      if (!kept?.tier) return "none";
      const { rows: [mine] } = await sql.query<{ off: boolean; held: boolean; spending: boolean }>(`
        select off, off and plan_at is not null as held, renewing_from > now() - make_interval(secs => $2) as spending
        from made_with_off where bot = $1`, [bot, SPEND_UNDER_WAY_MS / 1000]);
      if (mine?.held) return "held";
      if (mine?.spending || (!switchOff && !mine?.off)) return "none";
      const limit = madeWithLimitForTier(kept.tier);
      if (limit !== null && await this.#placesTaken(sql, owner) >= limit) return "none";
      if (!take) return "free";
      await sql.query(`
        insert into made_with_off (bot, off, plan_at, off_at) values ($1, true, now(), now())
        on conflict (bot) do update set off = true, plan_at = now(), off_at = case when made_with_off.off then coalesce(made_with_off.off_at, now()) else now() end,
          short_at = null, updated_at = now()`, [bot]);
      console.log(JSON.stringify({ type: "made_with_plan_bot", owner, bot }));
      return "taken";
    });
  }

  /** How many of a person's bots their plan covers now (switched off, with `plan_at`). */
  async #placesTaken(sql: Sql | Db, owner: string): Promise<number> {
    const { rows: [row] } = await sql.query<{ n: number }>(`
      select count(*)::int as n from made_with_off m join app_bots b using (bot) where b.owner = $1 and m.off and m.plan_at is not null`, [owner]);
    return row?.n ?? 0;
  }

  /**
   * A plan that just started fills its places (in #checkOwner's transaction, under the person's lock): `first` (the bot
   * a click is switching off, when that click found the start) before any other, then bots switched off and paid for
   * (the longest off first; their paid days stay), then live bots that still show the line (a look on Camel's app, or
   * an own app), the ones in the most servers first and the newest on a tie. A bot whose spend is under way
   * (SPEND_UNDER_WAY_MS) takes none; one whose spend's answer was lost longer ago can, keeping its key.
   */
  async #fillPlaces(sql: Sql, owner: string, tier: PaidTier, first?: string): Promise<void> {
    const recent = SPEND_UNDER_WAY_MS / 1000;
    const limit = madeWithLimitForTier(tier);
    let free = limit === null ? null : limit - await this.#placesTaken(sql, owner);
    if ((free === null || free > 0) && first) {
      const { rows: firstTaken } = await sql.query(`
        insert into made_with_off (bot, off, plan_at, off_at)
        select b.bot, true, now(), now() from app_bots b where b.bot = $1 and b.owner = $2
        on conflict (bot) do update set off = true, plan_at = now(), off_at = case when made_with_off.off then coalesce(made_with_off.off_at, now()) else now() end,
          short_at = null, updated_at = now()
        where made_with_off.plan_at is null and (made_with_off.renewing_from is null or made_with_off.renewing_from <= now() - make_interval(secs => $3))
        returning bot`, [first, owner, recent]);
      if (free !== null) free -= firstTaken.length;
    }
    if (free !== null && free <= 0) return;
    const { rows: paid } = await sql.query<{ bot: string }>(`
      update made_with_off set plan_at = now(), updated_at = now() where bot in (
        select m.bot from made_with_off m join app_bots b using (bot)
        where b.owner = $1 and m.off and m.plan_at is null and (m.renewing_from is null or m.renewing_from <= now() - make_interval(secs => $3))
        order by m.off_at nulls last, m.bot limit $2)
      returning bot`, [owner, free, recent]);
    if (free !== null) free -= paid.length;
    if (free !== null && free <= 0) return;
    await sql.query(`
      insert into made_with_off (bot, off, plan_at, off_at)
      select b.bot, true, now(), now() from app_bots b
      where b.owner = $1 and ${eligibleForPlan("b.bot")}
        and not exists (select 1 from made_with_off m where m.bot = b.bot and (m.off or m.renewing_from > now() - make_interval(secs => $3)))
      order by (select count(*) from discord_bindings g where g.bot = b.bot) desc, b.created_at desc, b.bot limit $2
      on conflict (bot) do update set off = true, plan_at = now(), off_at = now(), short_at = null, updated_at = now()`, [owner, free, recent]);
  }

  /**
   * A plan that just ended frees its places (in #checkOwner's transaction, under the person's lock): a bot with paid
   * days left keeps them, and the rounds renew it from credits before they end; one without gets the line back, with
   * no charge.
   */
  async #freePlaces(sql: Sql, owner: string, keep: number): Promise<void> {
    await sql.query(`
      update made_with_off m set off = case when m.paid_through > now() then m.off else false end,
        off_at = case when m.paid_through > now() then m.off_at end, plan_at = null, updated_at = now()
      where m.bot in (select placed.bot from made_with_off placed join app_bots b using (bot)
        where b.owner = $1 and placed.plan_at is not null order by placed.off_at nulls last, placed.bot offset $2)`, [owner, keep]);
  }

  /**
   * Send what Discord shows for these bots again, with or without the line as each goes now: their servers on Camel's
   * app queued (the ServerProfiles worker sends them), and an own app's About me sent now.
   */
  async apply(bots: string[]): Promise<void> {
    if (!bots.length) return;
    for (const bot of bots) await queueBotGuilds(this.#db, bot);
    const { rows } = await this.#db.query<{ bot: string; app: string }>("select bot, app from discord_bots where bot = any($1::text[]) and app is not null order by bot", [bots]);
    for (const row of rows) await this.#sendApp(row.bot, row.app);
  }

  /** An own app's About me sent with or without the line; one that can't be now is marked, for the next rounds. */
  async #sendApp(bot: string, app: string): Promise<string> {
    const result = this.#options.apps ? await this.#options.apps.matchMadeWith(app) : "none";
    if (result === "unreachable") {
      await this.#db.query(`insert into made_with_off (bot, app_due) values ($1, true) on conflict (bot) do update set app_due = true, updated_at = now()`, [bot]);
    } else {
      await this.#db.query(`update made_with_off set app_due = false where bot = $1 and app_due`, [bot]);
    }
    return result;
  }

  /**
   * Read a person's wallet and keep what it says of the plan, with a plan's start or end handled in the same
   * transaction, under the person's lock: a failure keeps neither, so the next read finds the change again. The read
   * starts before the lock (camelRun is never waited for under it), and its answer counts only if no read that started
   * later was kept already: a slow "plan" answer can't undo a newer "ended", nor the reverse. A plan that began or ended
   * adds all their bots to `changed`. Nothing is charged here: renewals are the rounds' (#renew). `first`: a bot being
   * switched off, which a start found here gives the first place (#fillPlaces).
   */
  async #checkOwner(owner: string, changed: Set<string>, first?: string): Promise<OwnerState> {
    // To the microsecond, as text (a Date would round it to the millisecond, and two reads can start in one).
    const { rows: [{ at }] } = await this.#db.query<{ at: string }>("select clock_timestamp()::text as at");
    const wallet = await this.#options.paidCredits.wallet(owner);
    const tier = wallet.plan?.tier ?? null;
    const through = wallet.plan ? (wallet.plan.endsAt ?? wallet.plan.renewsAt) : null;
    const { kept, change } = await transaction(this.#db, async sql => {
      await lockMadeWithOwner(sql, owner);
      const { rows: [before] } = await sql.query<{ tier: PaidTier | null; newer: boolean }>(
        `select ${storedTier} as tier, checked_at > $2::timestamptz as newer from made_with_owners o where owner = $1`, [owner, at]);
      if (before?.newer) return { kept: before.tier, change: null };
      await sql.query(`
        insert into made_with_owners (owner, plan, plan_through, checked_at, tier) values ($1, $2, $3, $4::timestamptz, $5)
        on conflict (owner) do update set plan = excluded.plan, tier = excluded.tier,
          plan_through = excluded.plan_through, checked_at = excluded.checked_at`, [owner, tier !== null, through, at, tier]);
      if ((before?.tier ?? null) === tier) return { kept: tier, change: null };
      if (!tier) await this.#freePlaces(sql, owner, 0);
      else if (before?.tier === "pro") await this.#freePlaces(sql, owner, MADE_WITH_PLAN_BOTS);
      else await this.#fillPlaces(sql, owner, tier, first);
      return { kept: tier, change: !tier ? "ended" : before?.tier ? "changed" : "started" };
    });
    if (change) {
      console.log(JSON.stringify({ type: `made_with_plan_${change}`, owner, tier: kept }));
      const { rows: bots } = await this.#db.query<{ bot: string }>("select bot from app_bots where owner = $1", [owner]);
      for (const { bot } of bots) changed.add(bot);
    }
    return { wallet, tier: kept };
  }

  /**
   * Renew a switched-off bot whose period ends soon (or has), as it is once its owner's wallet is read: nothing while
   * the plan covers it (or a free place in it it takes now); a place the plan no longer backs is let go (with no paid
   * days left, the line comes back, at no charge); else the next 30 days from credits, only if it's still due (#charge
   * decides that in one statement, so a stale list or two rounds never pay twice), or, too few, back on (its note says
   * why, and its paid time ends now, so switching off again starts a new period).
   */
  async #renew(owner: string, bot: string, changed: Set<string>): Promise<"plan" | "renewed" | "short" | "back" | "not_due"> {
    const state = await this.#checkOwner(owner, changed);
    let row = await this.#row(bot);
    if (!row?.off) return "not_due";
    if (state.tier && ["held", "taken"].includes(await this.#takePlace(owner, bot, { switchOff: false }))) return "plan";
    if (row.plan_at && !state.tier) {
      const left = await this.#asOwner(owner, bot, async sql => {
        await lockMadeWithOwner(sql, owner);
        const { rows: [after] } = await sql.query<{ off: boolean }>(`
          update made_with_off set plan_at = null, off = coalesce(paid_through > now(), false), off_at = case when paid_through > now() then off_at end, updated_at = now()
          where bot = $1 and plan_at is not null and not exists (select 1 from made_with_owners o where o.owner = $2 and o.plan)
          returning off`, [bot, owner]);
        return after;
      });
      if (left && !left.off) {
        changed.add(bot);
        return "back";
      }
      row = await this.#row(bot);
      if (!row?.off) return "not_due";
    }
    const charged = await this.#charge(owner, bot, { switchOff: false });
    if (charged === "paid") return "renewed";
    if (charged === "not_due") return "not_due";
    // Back on only if it still needs this period: a click may have paid for one since the spend was refused.
    const { rowCount } = await this.#asOwner(owner, bot, sql => sql.query(`
      update made_with_off set off = false, plan_at = null, off_at = null, short_at = now(), paid_through = least(paid_through, now()), updated_at = now()
      where bot = $1 and off and renewing_from is null and (paid_through is null or paid_through < now() + make_interval(secs => $2))`, [bot, RENEW_LEAD_MS / 1000]));
    if (!rowCount) return "not_due";
    console.log(JSON.stringify({ type: "made_with_short", bot, credits: state.wallet.credits }));
    changed.add(bot);
    return "short";
  }

  /** A lost answer can leave a marker even after a click switched the line back on. Only settle money already taken. */
  async #settleStale(owner: string, bot: string, start: Date): Promise<boolean> {
    const key = spendKey(bot, start);
    return this.#asOwner(owner, bot, async sql => {
      const { rows: [row] } = await sql.query(`select 1 from made_with_off where bot = $1 and renewing_from = $2
        and updated_at <= now() - make_interval(secs => $3) for update`, [bot, start, SPEND_UNDER_WAY_MS / 1000]);
      if (!row) return false;
      // The local debit commits before its credit_spends receipt. Older payments have only the receipt.
      const { rows: [entry] } = await sql.query(`select exists (select 1 from end_user_ledger
        where tenant = $1 and idempotency_key = $2 and end_user = $3 and kind = 'spend' and amount = $4)
        or exists (select 1 from credit_spends where key = $5 and owner = $3 and credits = $6) as paid`,
        [LOCAL_CREDIT_TENANT, `entry:${key}`, owner, -microOfCredits(MADE_WITH_OFF_CREDITS), key, MADE_WITH_OFF_CREDITS]);
      await sql.query(`update made_with_off set renewing_from = null, updated_at = now(),
        paid_through = case when $3 then greatest($2::timestamptz, now()) + make_interval(days => $4) else paid_through end,
        short_at = case when not $3 then short_at end where bot = $1`, [bot, start, entry.paid, MADE_WITH_OFF_DAYS]);
      return entry.paid;
    });
  }

  /**
   * Pay for a bot's next period, if it still needs one, decided in the statement that keeps its start: a click's when
   * it has no paid time left; a renewal's when it is switched off and its paid time ends within RENEW_LEAD (or has).
   * A start already kept (a spend under way, or one whose answer was lost) is used again whatever the time. The period
   * runs from the end of the one paid (or now, when that's past or there's none); its start is kept to the
   * millisecond before the spend, so the same period always has the same key: a retry after no answer, or a click
   * while another is under way, spends with it and takes nothing more. The reference names the bot by its id, which
   * never changes (camelRun refuses a key used again with other words). The period runs from that start, or from when
   * the spend's answer is recorded if that's later: a spend that threw and is asked again days later (by another
   * click) pays for 30 days from then, not from days ago. `paid`, `short` (nothing taken) or `not_due` (nothing
   * asked: paid already, by another click or round). `switchOff`: its owner's click, which switches it off once paid; a
   * renewal leaves the switch as it is (switched on meanwhile, the days are theirs to switch off again for free). Paid,
   * it isn't one of the plan's bots (a place it held without the plan is let go).
   */
  async #charge(owner: string, bot: string, { switchOff }: { switchOff: boolean }): Promise<"paid" | "short" | "not_due"> {
    const transfers = await hasTransferSchema(this.#db);
    const { rows: [row] } = await this.#asOwner(owner, bot, sql => switchOff
      ? sql.query<{ start: Date }>(`
          insert into made_with_off (bot, renewing_from) values ($1, date_trunc('milliseconds', now()))
          on conflict (bot) do update set renewing_from = coalesce(made_with_off.renewing_from, date_trunc('milliseconds', greatest(made_with_off.paid_through, now()))), updated_at = now()
          where made_with_off.renewing_from is not null or made_with_off.paid_through is null or made_with_off.paid_through <= now()
          returning renewing_from as start`, [bot])
      : sql.query<{ start: Date }>(`
          update made_with_off set renewing_from = date_trunc('milliseconds', greatest(paid_through, now())), updated_at = now()
          where bot = $1 and renewing_from is null and off ${transfers ? "and renew_from_credits" : ""} and (paid_through is null or paid_through < now() + make_interval(secs => $2))
          returning renewing_from as start`, [bot, RENEW_LEAD_MS / 1000]));
    if (!row) return "not_due";
    const start = new Date(row.start);
    const key = spendKey(bot, start);
    const paid = await this.#options.paidCredits.spend(owner, MADE_WITH_OFF_CREDITS, key, `No Made with camelAI line on bot ${bot} for ${MADE_WITH_OFF_DAYS} days`);
    if (paid) {
      const { rows: [from] } = await this.#db.query<{ from: Date }>(`
        update made_with_off set off = off or $4, off_at = case when $4 and not off then now() else off_at end, plan_at = null,
          paid_through = greatest($2::timestamptz, now()) + make_interval(days => $3), renewing_from = null, short_at = null, updated_at = now()
        where bot = $1 and renewing_from = $2::timestamptz returning paid_through - make_interval(days => $3) as from`, [bot, start, MADE_WITH_OFF_DAYS, switchOff]);
      console.log(JSON.stringify({ type: "made_with_paid", bot, from: (from?.from ?? start).toISOString() }));
    } else {
      await this.#db.query(`update made_with_off set renewing_from = null, updated_at = now() where bot = $1 and renewing_from = $2::timestamptz`, [bot, start]);
    }
    return paid ? "paid" : "short";
  }

  async #row(bot: string): Promise<OffRow | null> {
    const { rows } = await this.#db.query<OffRow>(`
      select off, paid_through, short_at, plan_at, coalesce(renewing_from > now() - make_interval(secs => $2), false) as spending
      from made_with_off where bot = $1`, [bot, SPEND_UNDER_WAY_MS / 1000]);
    return rows[0] ?? null;
  }
}

/**
 * What a bot's Settings say, from the plan, its row and how many bots the plan covers now (`taken`; src/discord/
 * made-with-off.ts's rule), with what switching it off costs: the same checks, in the same order, as set() (a place
 * in the plan unless a payment for it is under way, then paid days left, else a period's price).
 */
function viewOf(tier: PaidTier | null, row: OffRow | null, taken: number): Omit<MadeWithView, "storeUrl"> {
  const now = Date.now();
  const paid = row?.paid_through && row.paid_through.getTime() > now ? row.paid_through.toISOString() : null;
  const limit = madeWithLimitForTier(tier ?? "free");
  const places = tier ? { used: taken, of: limit } : null;
  if (tier && row?.off && row.plan_at) return { shown: false, why: "plan", until: null, plan: places, price: 0 };
  if (row?.off && paid) return { shown: false, why: "paid", until: paid, plan: places, price: 0 };
  const free = (tier && (limit === null || taken < limit) && !row?.spending) || paid !== null;
  const price: MadeWithPrice = free ? 0 : MADE_WITH_OFF_CREDITS;
  if (row?.spending && !free) return { shown: true, why: "paying", until: null, plan: places, price };
  if (row?.short_at) return { shown: true, why: "short", until: null, plan: places, price };
  return { shown: true, why: "shown", until: paid, plan: places, price };
}
