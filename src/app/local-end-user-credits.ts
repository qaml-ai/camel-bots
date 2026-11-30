/**
 * Local Postgres end-user credits engine for camel-bots (ported from camelRun's end-user-credits.ts).
 * All amounts are integer micro-USD (1 USD = 1,000,000). Allowances count raw cost; balance, ledger amounts,
 * lots and daily limits count charged amounts (raw cost plus markupBps).
 */
import { randomUUID } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { FREE_TIER } from "../shared/free-tier.ts";
import type { PlanTier, TierRolloutMode } from "../shared/tiers.ts";
import { isFounder } from "./founders.ts";
import { activeOwnerTier, hasPurchasesSchema } from "./creator-sql.ts";

export const MONTHLY_POOL_KEY = "monthly";
export const isUserAiBucket = (bucket: string): boolean => bucket === "builder" || bucket.startsWith("bot:");
export const LOCAL_CREDIT_TENANT = "camel-bots";

const MAX_LOT_MS = 400 * 86_400_000;
export const MICROS = 1_000_000;
export const MONTHLY_FREE_ALLOWANCE_MICROS = Math.round(FREE_TIER.monthlyUsd * MICROS);
const MAX_AMOUNT = 1_000_000 * MICROS;
/**
 * The founders' AI allowance (src/app/founders.ts), for each bucket a day and for the monthly pool: $1,000,000, the
 * most an allowance can be, so in effect none. Their spend is still recorded, as free AI, and never charged.
 */
export const FOUNDERS_AI_MICROS = MAX_AMOUNT;
export const FOUNDERS_AI_USD = FOUNDERS_AI_MICROS / MICROS;
/** The most one run of theirs may spend (its spendLimitUsd), about what one could before: a stop for a run gone wrong, not a budget. */
export const FOUNDERS_RUN_USD = 1_000;
const BUCKET_NAME = /^[A-Za-z0-9_.:@/-]{1,100}$/;
const ALLOWANCE_KEY = /^(?:[A-Za-z0-9_.:@/-]{1,100}\*?|\*)$/;
const END_USER_ID = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 200;

export const ENTRY_KINDS = ["grant", "refund", "adjustment", "spend"] as const;
export type EntryKind = typeof ENTRY_KINDS[number];
export type LedgerKind = EntryKind | "usage" | "expiry";
export const LEDGER_KINDS: readonly LedgerKind[] = [...ENTRY_KINDS, "usage", "expiry"];

export type Allowances = Record<string, number>;
export type LocalEndUserSettings = {
  enabled: boolean;
  allowances: Allowances;
  sharedAllowances: Allowances;
  bucketLimits: Allowances;
  dailyLimit: number | null;
  markupBps: number;
  lowBalance: number | null;
  allowanceWarningPercent: number | null;
  updatedAt: number | null;
};

export const DEFAULT_SETTINGS: Readonly<LocalEndUserSettings> = Object.freeze({
  enabled: false,
  allowances: {},
  sharedAllowances: {},
  bucketLimits: {},
  dailyLimit: null,
  markupBps: 0,
  lowBalance: null,
  allowanceWarningPercent: null,
  updatedAt: null,
});

export class LocalCreditError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly endUser?: string;
  readonly bucket?: string;
  readonly reason?: CreditReason;
  readonly refundable?: number;
  readonly available?: number;
  constructor(
    status: number,
    message: string,
    code?: string,
    extra: { endUser?: string; bucket?: string; reason?: CreditReason; refundable?: number; available?: number } = {},
  ) {
    super(message);
    this.name = "LocalCreditError";
    this.status = status;
    this.code = code;
    this.endUser = extra.endUser;
    this.bucket = extra.bucket;
    this.reason = extra.reason;
    this.refundable = extra.refundable;
    this.available = extra.available;
  }
}

export type CreditReason = "balance" | "daily_limit" | "bucket_limit";
export type CreditRefusal = { endUser: string; bucket: string; reason: CreditReason; message: string };

export type LocalLedgerEntry = {
  id: number;
  kind: LedgerKind;
  amount: number;
  raw: number;
  allowance: number;
  writtenOff: number;
  bucket: string | null;
  key: string;
  reference: string | null;
  description: string | null;
  metadata: Record<string, unknown>;
  balanceAfter: number;
  createdAt: number;
};

export type AllowancePool = { key: string; allowance: number; allowanceSpent: number; held: number; allowanceLeft: number };
export type BucketDay = {
  pool: AllowancePool | null;
  bucket: string;
  allowance: number;
  allowanceSpent: number;
  paidSpent: number;
  writtenOff: number;
  held: number;
  allowanceLeft: number;
  paidLimit: number | null;
};

export type LocalLot = { key: string | null; amount: number; remaining: number; expiresAt: number | null; createdAt: number | null };

export type LedgerQuery = { limit?: number; before?: number; kinds?: LedgerKind[]; from?: number; to?: number; bucket?: string; moved?: boolean };
export type UsageQuery = { from?: number; to?: number; step?: "hour" | "day"; bucket?: string };
export type LocalEndUserUsage = {
  step: "hour" | "day";
  from: number;
  to: number;
  rows: { at: number; bucket: string | null; call: string | null; agent: string | null; calls: number; raw: number; allowance: number; paid: number; writtenOff: number }[];
};
export type DaysQuery = { from?: string; to?: string; bucket?: string; limit?: number };
export type LocalEndUserDay = {
  day: string;
  freeRaw: number;
  paidCharged: number;
  writtenOff: number;
  granted: number;
  refunded: number;
  adjusted: number;
  spent: number;
  expired: number;
  entries: number;
  buckets: { bucket: string; freeRaw: number; paidCharged: number; writtenOff: number }[];
};

const MAX_DAYS = 366;
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const utcMonthStart = (day: string): string => `${day.slice(0, 7)}-01`;
export function utcNextMonthStart(day: string): string {
  const first = new Date(`${utcMonthStart(day)}T00:00:00Z`);
  return utcDay(first.setUTCMonth(first.getUTCMonth() + 1));
}
const dayAfter = (day: string, days: number) => utcDay(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000);
const dollars = (micros: number) => `${micros < 0 ? "-" : ""}$${(Math.abs(micros) / MICROS).toFixed(2)}`;

function dayInput(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || utcDay(Date.parse(`${value}T00:00:00Z`)) !== value) {
    throw new LocalCreditError(400, `${what} must be a UTC day, YYYY-MM-DD`);
  }
  return value;
}

function bucketInput(value: unknown, what = "bucket"): string {
  if (typeof value !== "string" || !BUCKET_NAME.test(value)) {
    throw new LocalCreditError(400, `${what} must be 1–100 characters of letters, digits and _ . : @ / -`);
  }
  return value;
}

function endUserInput(value: unknown): string {
  if (!END_USER_ID(value)) throw new LocalCreditError(400, "An end user's id is its subject: a string of 1–200 characters");
  return value;
}

const amountInput = (value: unknown, what: string, { min = 0, nullable = false } = {}): number | null => {
  if (value === null && nullable) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > MAX_AMOUNT) {
    throw new LocalCreditError(400, `${what} must be an integer number of micro-USD from ${min} to ${MAX_AMOUNT}${nullable ? ", or null" : ""}`);
  }
  return value;
};

function allowancesInput(value: unknown, removable: boolean, what = "allowances"): Record<string, number | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new LocalCreditError(400, `${what} must be an object of bucket (or "prefix*", or "*") to micro-USD per day`);
  }
  const entries = Object.entries(value);
  if (entries.length > 100) throw new LocalCreditError(400, `${what} may have at most 100 keys`);
  return Object.fromEntries(entries.map(([key, amount]) => {
    if (!ALLOWANCE_KEY.test(key)) throw new LocalCreditError(400, `${what}: "${key}" is not a bucket, a "prefix*" or "*"`);
    return [key, amountInput(amount, `${what}["${key}"]`, { nullable: removable })];
  }));
}

function mergeKeys(current: Allowances, overrides: Record<string, number | null> | undefined, what: string): Allowances {
  const merged: Allowances = { ...current };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  if (Object.keys(merged).length > 100) throw new LocalCreditError(400, `At most 100 ${what} keys`);
  return merged;
}

function keyFor(merged: Allowances, bucket: string): string | undefined {
  if (Object.hasOwn(merged, bucket)) return bucket;
  let best: string | undefined;
  for (const key of Object.keys(merged)) {
    if (key === "*" || !key.endsWith("*") || !bucket.startsWith(key.slice(0, -1))) continue;
    if (!best || key.length > best.length) best = key;
  }
  return best ?? (Object.hasOwn(merged, "*") ? "*" : undefined);
}

function keyedFor(merged: Allowances, bucket: string): number | undefined {
  const key = keyFor(merged, bucket);
  return key === undefined ? undefined : merged[key];
}

function allowanceFor(tenant: Allowances, own: Allowances, bucket: string): number {
  return keyedFor({ ...tenant, ...own }, bucket) ?? 0;
}

function bucketLimitFor(tenant: Allowances, own: Allowances, bucket: string): number | null {
  return keyedFor({ ...tenant, ...own }, bucket) ?? null;
}

type DaySpend = { bucket: string; allowance_spent: number | string; paid_spent: number | string; written_off: number | string };
type Room = {
  pool: string | null;
  allowanceSpent: number;
  allowance: number;
  allowanceLeft: number;
  paidRoom: number;
  bound: CreditReason;
  balance: number;
  dailyLimit: number | null;
  bucketLimit: number | null;
};

function allowanceScope(settings: LocalEndUserSettings, user: any, bucket: string, monthly?: number) {
  if (monthly !== undefined) {
    if (isUserAiBucket(bucket)) return { key: MONTHLY_POOL_KEY, allowance: monthly, includes: isUserAiBucket };
    if (!bucket.startsWith("decide:") && bucket !== "triage" && bucket !== "heal") {
      return { key: null, allowance: 0, includes: (other: string) => other === bucket };
    }
  }
  if (isFounder(user?.id)) {
    if (bucket.startsWith("bot:")) return { key: "bot:*", allowance: FOUNDERS_AI_MICROS, includes: (other: string) => other.startsWith("bot:") };
    if (bucket === "builder" || bucket.startsWith("decide:")) return { key: null, allowance: FOUNDERS_AI_MICROS, includes: (other: string) => other === bucket };
  }
  const shared = { ...settings.sharedAllowances, ...user?.shared_allowances };
  const key = monthly === undefined ? keyFor(shared, bucket) : undefined;
  const own = user?.allowances ?? {};
  return {
    key: key ?? null,
    allowance: key === undefined ? allowanceFor(settings.allowances, own, bucket) : shared[key]!,
    includes: (other: string) => key === undefined ? other === bucket : keyFor(shared, other) === key,
  };
}

function allowanceTotals(scope: ReturnType<typeof allowanceScope>, days: DaySpend[]) {
  const allowanceSpent = days.filter(row => scope.includes(row.bucket)).reduce((total, row) => total + Number(row.allowance_spent), 0);
  return { allowance: scope.allowance, allowanceSpent, held: 0, allowanceLeft: Math.max(0, scope.allowance - allowanceSpent) };
}

export function marked(raw: number, markupBps: number): number {
  return raw <= 0 ? 0 : Math.ceil(raw * (10_000 + markupBps) / 10_000);
}

const settingsView = (row: any): LocalEndUserSettings => row ? {
  enabled: row.enabled,
  allowances: row.allowances ?? {},
  sharedAllowances: row.shared_allowances ?? {},
  bucketLimits: row.bucket_limits ?? {},
  dailyLimit: row.daily_limit === null ? null : Number(row.daily_limit),
  markupBps: row.markup_bps,
  lowBalance: row.low_balance === null ? null : Number(row.low_balance),
  allowanceWarningPercent: row.allowance_warning_percent ?? null,
  updatedAt: Number(row.updated_at),
} : { ...DEFAULT_SETTINGS, allowances: {}, sharedAllowances: {}, bucketLimits: {} };

const entryView = (row: any): LocalLedgerEntry => ({
  id: Number(row.id),
  kind: row.kind,
  amount: Number(row.amount),
  raw: Number(row.raw),
  allowance: Number(row.allowance),
  writtenOff: Number(row.written_off ?? 0),
  bucket: row.bucket,
  key: row.idempotency_key.startsWith("entry:") ? row.idempotency_key.slice(6) : row.idempotency_key,
  reference: row.reference,
  description: row.description ?? null,
  metadata: row.metadata ?? {},
  balanceAfter: Number(row.balance_after),
  createdAt: Number(row.created_at),
});

const lotKey = (key: string) => key.replace(/^(?:entry|lot):/, "");
export const PLAN_LOT_KEY = /^(entry:|lot:)?(discord-plan|stripe-plan)/;

type LotMove = "none" | { expiresAt: number } | { first: string };

async function moveLots(
  sql: Sql,
  entry: { tenant: string; endUser: string; kind: LedgerKind; amount: number; key: string; lots?: LotMove },
  before: number,
  after: number,
  now: number,
) {
  const { tenant, endUser, amount } = entry;
  if (amount > 0) {
    if (entry.lots && typeof entry.lots === "object" && "expiresAt" in entry.lots) {
      const remaining = Math.min(amount, Math.max(0, after));
      await sql.query(
        "insert into end_user_lots (tenant, end_user, key, amount, remaining, expires_at, created_at) values ($1, $2, $3, $4, $5, $6, $7)",
        [tenant, endUser, entry.key, amount, remaining, entry.lots.expiresAt, now],
      );
    }
    return;
  }
  if (amount === 0) return;
  const { rows: lots } = await sql.query(
    "select id, key, remaining from end_user_lots where tenant = $1 and end_user = $2 and remaining > 0 order by expires_at, id",
    [tenant, endUser],
  );
  if (!lots.length) return;
  let owed = -amount;
  const rest = Math.max(0, before - lots.reduce((total, lot) => total + Number(lot.remaining), 0));
  const take = async (lot: any) => {
    const taken = Math.min(owed, Number(lot.remaining));
    if (taken <= 0) return;
    lot.remaining = Number(lot.remaining) - taken;
    owed -= taken;
    await sql.query("update end_user_lots set remaining = $2 where id = $1", [lot.id, lot.remaining]);
  };
  const first = entry.lots && typeof entry.lots === "object" && "first" in entry.lots ? entry.lots.first : null;
  const named = first === null ? undefined : lots.find(lot => lotKey(lot.key) === first);
  if (named) await take(named);
  if (entry.kind === "refund") owed -= Math.min(owed, rest);
  for (const lot of lots) if (owed > 0) await take(lot);
}

async function appendEntry(
  sql: Sql,
  entry: {
    tenant: string;
    endUser: string;
    kind: LedgerKind;
    amount: number;
    raw?: number;
    allowance?: number;
    writtenOff?: number;
    bucket?: string | null;
    key: string;
    reference?: string | null;
    description?: string | null;
    metadata?: Record<string, unknown>;
    lots?: LotMove;
  },
  balance: number,
  now = Date.now(),
): Promise<LocalLedgerEntry> {
  const after = balance + entry.amount;
  if (entry.lots !== "none") await moveLots(sql, entry, balance, after, now);
  const row = (await sql.query(`
    insert into end_user_ledger (tenant, end_user, kind, amount, raw, allowance, written_off, bucket, idempotency_key, reference, description, metadata, balance_after, created_at)
    values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) on conflict (tenant, idempotency_key) do nothing returning *`,
  [entry.tenant, entry.endUser, entry.kind, entry.amount, entry.raw ?? 0, entry.allowance ?? 0, entry.writtenOff ?? 0, entry.bucket ?? null, entry.key, entry.reference ?? null, entry.description ?? null, JSON.stringify(entry.metadata ?? {}), after, now])).rows[0];
  if (!row) throw new Error(`Ledger key ${entry.key} was posted already`);
  if (entry.amount) {
    await sql.query("update end_users set balance = $3, updated_at = $4 where tenant = $1 and id = $2", [entry.tenant, entry.endUser, after, now]);
  }
  return entryView(row);
}

async function expireLots(sql: Sql, tenant: string, user: any, now: number): Promise<boolean> {
  const { rows: due } = await sql.query(
    "select * from end_user_lots where tenant = $1 and end_user = $2 and remaining > 0 and expires_at <= $3 order by expires_at, id",
    [tenant, user.id, now],
  );
  if (!due.length) return false;
  let balance = Number(user.balance), any = false;
  for (const lot of due) {
    const lost = Math.min(Number(lot.remaining), Math.max(0, balance));
    await sql.query("update end_user_lots set remaining = 0 where id = $1", [lot.id]);
    if (lost <= 0) continue;
    const entry = await appendEntry(sql, {
      tenant,
      endUser: user.id,
      kind: "expiry",
      amount: -lost,
      key: `expiry:${lot.id}:${now}`,
      reference: lotKey(lot.key),
      metadata: { lot: lotKey(lot.key), expiresAt: Number(lot.expires_at), amount: Number(lot.amount) },
      lots: "none",
    }, balance, now);
    balance = entry.balanceAfter;
    any = true;
  }
  return any;
}

async function lockEndUser(sql: Sql, tenant: string, id: string, now = Date.now()) {
  await sql.query("insert into end_users (tenant, id, created_at, updated_at) values ($1, $2, $3, $3) on conflict (tenant, id) do nothing", [tenant, id, now]);
  const user = (await sql.query("select * from end_users where tenant = $1 and id = $2 for update", [tenant, id])).rows[0];
  return await expireLots(sql, tenant, user, now)
    ? (await sql.query("select * from end_users where tenant = $1 and id = $2", [tenant, id])).rows[0]
    : user;
}

async function lotsOf(sql: Sql | Db, tenant: string, id: string, balance: number, now: number): Promise<LocalLot[]> {
  const { rows } = await sql.query(
    "select key, amount, remaining, expires_at, created_at from end_user_lots where tenant = $1 and end_user = $2 and remaining > 0 order by expires_at, id",
    [tenant, id],
  );
  const lots: LocalLot[] = rows.filter(row => Number(row.expires_at) > now).map(row => ({
    key: lotKey(row.key),
    amount: Number(row.amount),
    remaining: Number(row.remaining),
    expiresAt: Number(row.expires_at),
    createdAt: Number(row.created_at),
  }));
  const rest = balance - rows.reduce((total, row) => total + Number(row.remaining), 0);
  if (rest > 0) lots.push({ key: null, amount: rest, remaining: rest, expiresAt: null, createdAt: null });
  return lots;
}

/** In a monthly view only user AI's free spend spans days. Paid limits and write-offs always use one UTC day. */
async function spendByBucket(sql: Sql | Db, tenant: string, id: string, day: string, monthly: boolean): Promise<DaySpend[]> {
  if (!monthly) return (await sql.query<DaySpend>(
    "select bucket, allowance_spent, paid_spent, written_off from end_user_days where tenant = $1 and end_user = $2 and day = $3",
    [tenant, id, day],
  )).rows;
  return (await sql.query<DaySpend>(`select bucket, sum(allowance_spent) as allowance_spent,
      coalesce(sum(paid_spent) filter (where day = $3::date), 0) as paid_spent,
      coalesce(sum(written_off) filter (where day = $3::date), 0) as written_off
    from end_user_days where tenant = $1 and end_user = $2 and day >= $4::date and day < $5::date
      and (day = $3::date or bucket = 'builder' or bucket like 'bot:%')
    group by bucket`, [tenant, id, day, utcMonthStart(day), utcNextMonthStart(day)])).rows;
}

function paidLimitFor(settings: LocalEndUserSettings, own: Allowances, bucket: string, monthly: boolean) {
  return monthly && !isUserAiBucket(bucket) ? 0 : bucketLimitFor(settings.bucketLimits, own, bucket);
}

async function room(sql: Sql | Db, tenant: string, user: any, settings: LocalEndUserSettings, bucket: string, day: string, monthly?: number): Promise<Room> {
  const days = await spendByBucket(sql, tenant, user.id, day, monthly !== undefined && isUserAiBucket(bucket));
  const scope = allowanceScope(settings, user, bucket, monthly);
  const totals = allowanceTotals(scope, days);
  const paidToday = days.reduce((total, row) => total + Number(row.paid_spent), 0);
  const dailyLimit = user.daily_limit !== null && user.daily_limit !== undefined ? Number(user.daily_limit) : settings.dailyLimit;
  const bucketLimit = paidLimitFor(settings, user.bucket_limits ?? {}, bucket, monthly !== undefined);
  const bucketPaid = Number(days.find(row => row.bucket === bucket)?.paid_spent ?? 0);
  const balance = Number(user.balance);
  const byBalance = balance;
  const byLimit = dailyLimit === null ? Infinity : dailyLimit - paidToday;
  const byBucket = bucketLimit === null ? Infinity : bucketLimit - bucketPaid;
  const least = Math.min(byBalance, byLimit, byBucket);
  return {
    pool: scope.key,
    allowance: totals.allowance,
    allowanceSpent: totals.allowanceSpent,
    allowanceLeft: totals.allowanceLeft,
    paidRoom: least,
    bound: least === byBucket ? "bucket_limit" : least === byBalance ? "balance" : "daily_limit",
    balance,
    dailyLimit,
    bucketLimit,
  };
}

function refusalMessage(endUser: string, bucket: string, left: Room): CreditRefusal {
  const period = left.pool === MONTHLY_POOL_KEY && isUserAiBucket(bucket) ? "for this month" : "today";
  const free = left.allowance <= 0 ? `"${bucket}" has no free allowance`
    : left.allowanceLeft > 0 ? `${dollars(left.allowanceLeft)} is left of the free ${dollars(left.allowance)} for "${bucket}" ${period}`
    : `the free ${dollars(left.allowance)} for "${bucket}" ${period} is used up`;
  return left.bound === "daily_limit"
    ? { endUser, bucket, reason: "daily_limit", message: `This end user reached their daily credit limit of ${dollars(left.dailyLimit ?? 0)}, and ${free}` }
    : left.bound === "bucket_limit"
      ? { endUser, bucket, reason: "bucket_limit", message: left.bucketLimit ? `This end user reached the daily limit of ${dollars(left.bucketLimit)} of paid credit for "${bucket}", and ${free}` : `"${bucket}" spends no paid credit, and ${free}` }
      : { endUser, bucket, reason: "balance", message: `This end user is out of credit: ${free}, and their balance is ${dollars(left.balance)}` };
}

export function creditError(refused: CreditRefusal): LocalCreditError {
  return new LocalCreditError(402, refused.message, "END_USER_CREDIT", {
    endUser: refused.endUser,
    bucket: refused.bucket,
    reason: refused.reason,
  });
}

export class LocalEndUserCredits {
  readonly db: Db;
  readonly tenant: string;
  readonly team: ReadonlySet<string>;
  readonly monthlyFreeTier: TierRolloutMode;
  private readonly resolvePlanTier?: (owner: string, now?: Date) => Promise<PlanTier>;
  constructor(db: Db, tenant = LOCAL_CREDIT_TENANT, team: Iterable<string> = [], options: {
    monthlyFreeTier?: TierRolloutMode;
    resolvePlanTier?: (owner: string, now?: Date) => Promise<PlanTier>;
  } = {}) {
    this.db = db;
    this.tenant = tenant;
    this.team = new Set(team);
    this.monthlyFreeTier = options.monthlyFreeTier ?? "off";
    this.resolvePlanTier = options.resolvePlanTier;
  }

  monthlyCovered(id: string): boolean {
    return this.monthlyFreeTier === "on" || (this.monthlyFreeTier === "team" && (id.startsWith("pw_") || this.team.has(id)));
  }

  private async monthlyAllowance(sql: Db | Sql, id: string, user: { shared_allowances?: Allowances } | undefined, now: number, bucket?: string) {
    if (!this.monthlyCovered(id)) return undefined;
    if (bucket !== undefined && !isUserAiBucket(bucket)) return 0;
    if (isFounder(id)) return FOUNDERS_AI_MICROS;
    const at = new Date(now);
    const tier = this.resolvePlanTier ? await this.resolvePlanTier(id, at)
      : await activeOwnerTier(sql, id, at, await hasPurchasesSchema(this.db, sql));
    const allowance = Number(user?.shared_allowances?.[MONTHLY_POOL_KEY] ?? MONTHLY_FREE_ALLOWANCE_MICROS);
    return tier === "free" ? allowance : 0;
  }

  async settings(sql: Sql | Db = this.db): Promise<LocalEndUserSettings> {
    return settingsView((await sql.query("select * from end_user_settings where tenant = $1", [this.tenant])).rows[0]);
  }

  async setSettings(input: Record<string, unknown>, { merge = false } = {}): Promise<LocalEndUserSettings> {
    const known = ["enabled", "allowances", "sharedAllowances", "bucketLimits", "dailyLimit", "markupBps", "lowBalance", "allowanceWarningPercent"];
    const unknown = Object.keys(input).find(key => !known.includes(key));
    if (unknown) throw new LocalCreditError(400, `Unknown setting ${unknown}`);
    if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new LocalCreditError(400, "enabled must be true or false");
    const allowances = input.allowances === undefined ? undefined : allowancesInput(input.allowances, merge);
    const sharedAllowances = input.sharedAllowances === undefined ? undefined : allowancesInput(input.sharedAllowances, merge, "sharedAllowances");
    const bucketLimits = input.bucketLimits === undefined ? undefined : allowancesInput(input.bucketLimits, merge, "bucketLimits");
    const dailyLimit = input.dailyLimit === undefined ? undefined : amountInput(input.dailyLimit, "dailyLimit", { nullable: true });
    const lowBalance = input.lowBalance === undefined ? undefined : amountInput(input.lowBalance, "lowBalance", { nullable: true });
    if (input.markupBps !== undefined && (typeof input.markupBps !== "number" || !Number.isSafeInteger(input.markupBps) || input.markupBps < 0 || input.markupBps > 100_000)) {
      throw new LocalCreditError(400, "markupBps must be an integer from 0 to 100000");
    }
    const warning = input.allowanceWarningPercent;
    if (warning !== undefined && warning !== null && (typeof warning !== "number" || !Number.isInteger(warning) || warning < 1 || warning > 100)) {
      throw new LocalCreditError(400, "allowanceWarningPercent must be 1..100 or null");
    }
    const params: unknown[] = [this.tenant, Date.now()];
    const param = (value: unknown) => `$${params.push(value)}`;
    const sets: string[] = [], limits: string[] = [];
    const values: Record<string, string> = {
      enabled: "false",
      allowances: "'{}'::jsonb",
      shared_allowances: "'{}'::jsonb",
      bucket_limits: "'{}'::jsonb",
      daily_limit: "null",
      markup_bps: "0",
      low_balance: "null",
      allowance_warning_percent: "null",
    };
    const column = (name: string, value: unknown) => {
      values[name] = param(value);
      sets.push(`${name} = excluded.${name}`);
    };
    const map = (name: string, given: Record<string, number | null> | undefined) => {
      if (!given) return;
      const set = JSON.stringify(Object.fromEntries(Object.entries(given).filter(([, amount]) => amount !== null)));
      if (!merge) return column(name, set);
      const removed = Object.keys(given).filter(key => given[key] === null);
      values[name] = `${param(set)}::jsonb`;
      const merged = `(s.${name} || ${values[name]}) - ${param(removed)}::text[]`;
      sets.push(`${name} = ${merged}`);
      limits.push(`(select count(*) from jsonb_object_keys(${merged})) <= 100`);
    };
    if (input.enabled !== undefined) column("enabled", input.enabled);
    map("allowances", allowances);
    map("shared_allowances", sharedAllowances);
    map("bucket_limits", bucketLimits);
    if (dailyLimit !== undefined) column("daily_limit", dailyLimit);
    if (input.markupBps !== undefined) column("markup_bps", input.markupBps);
    if (lowBalance !== undefined) column("low_balance", lowBalance);
    if (warning !== undefined) column("allowance_warning_percent", warning);
    const names = Object.keys(values);
    const row = (await this.db.query(`
      insert into end_user_settings as s (tenant, ${names.join(", ")}, updated_at) values ($1, ${names.map(name => values[name]).join(", ")}, $2)
      on conflict (tenant) do update set ${[...sets, "updated_at = excluded.updated_at"].join(", ")}
      ${limits.length ? `where ${limits.join(" and ")}` : ""}
      returning *`, params)).rows[0];
    if (!row) throw new LocalCreditError(400, "At most 100 keys in each of allowances, sharedAllowances and bucketLimits");
    return settingsView(row);
  }

  async list(options: { limit?: number; after?: string; belowLowBalance?: boolean } = {}) {
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50) || 50, 1), 200);
    const { rows } = await this.db.query(
      `select id, balance, created_at, updated_at from end_users where tenant = $1 and ($2::text is null or id > $2)
       ${options.belowLowBalance ? "and balance < coalesce(low_balance, (select low_balance from end_user_settings where tenant = $1))" : ""} order by id limit $3`,
      [this.tenant, options.after ?? null, limit + 1],
    );
    const page = rows.slice(0, limit).map(row => ({
      id: row.id as string,
      balance: Number(row.balance),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }));
    return { endUsers: page, ...(rows.length > limit ? { next: page.at(-1)!.id } : {}) };
  }

  /** The plan period still ends on the lot's expiry when all its credits have been spent. */
  async planPeriodEnd(id: string, now: number): Promise<number | null> {
    const { rows: [row] } = await this.db.query(
      `select min(expires_at) as expires_at from end_user_lots
       where tenant = $1 and end_user = $2 and expires_at > $3 and key ~ $4`,
      [this.tenant, id, now, PLAN_LOT_KEY.source],
    );
    return row?.expires_at == null ? null : Number(row.expires_at);
  }

  async get(id: string, buckets: string[] = [], now = Date.now()) {
    endUserInput(id);
    if ((await this.db.query("select 1 from end_user_lots where tenant = $1 and end_user = $2 and remaining > 0 and expires_at <= $3 limit 1", [this.tenant, id, now])).rowCount) {
      await transaction(this.db, sql => lockEndUser(sql, this.tenant, id, now));
    }
    const day = utcDay(now);
    const [settings, user, days] = await Promise.all([
      this.settings(),
      this.db.query("select * from end_users where tenant = $1 and id = $2", [this.tenant, id]).then(result => result.rows[0]),
      spendByBucket(this.db, this.tenant, id, day, this.monthlyCovered(id)),
    ]);
    const monthly = await this.monthlyAllowance(this.db, id, user, now);
    const own: Allowances = user?.allowances ?? {}, ownLimits: Allowances = user?.bucket_limits ?? {};
    const shared = { ...settings.sharedAllowances, ...user?.shared_allowances };
    if (isFounder(id)) shared["bot:*"] = FOUNDERS_AI_MICROS;
    const configured = { ...settings.allowances, ...own, ...(monthly === undefined ? shared : {}), ...settings.bucketLimits, ...ownLimits };
    const spentByName = new Map(days.map(row => [row.bucket, row]));
    const names = new Set<string>([
      ...spentByName.keys(),
      ...buckets.map(bucket => monthly !== undefined && bucket === "*" ? bucket : bucketInput(bucket)),
      ...Object.keys(configured).filter(key => !key.endsWith("*")),
    ]);
    let pools: AllowancePool[];
    if (monthly === undefined) {
      pools = Object.keys(shared).sort().map(key => {
        const scope = { key, allowance: shared[key]!, includes: (bucket: string) => keyFor(shared, bucket) === key };
        return { key, ...allowanceTotals(scope, days) };
      });
    } else {
      const totals = allowanceTotals({ key: MONTHLY_POOL_KEY, allowance: monthly, includes: isUserAiBucket }, days);
      pools = [{ key: MONTHLY_POOL_KEY, ...totals }, { key: "bot:*", ...totals }];
    }
    const scopedUser = user ?? { id };
    const today: BucketDay[] = [...names].sort().map(bucket => {
      const spent = spentByName.get(bucket);
      const scope = allowanceScope(settings, scopedUser, bucket, monthly);
      const pool = scope.key === null ? null : pools.find(p => p.key === scope.key)!;
      const totals = pool ?? allowanceTotals(scope, spent ? [spent] : []);
      return {
        bucket,
        allowance: totals.allowance,
        allowanceSpent: Number(spent?.allowance_spent ?? 0),
        paidSpent: Number(spent?.paid_spent ?? 0),
        writtenOff: Number(spent?.written_off ?? 0),
        held: 0,
        allowanceLeft: totals.allowanceLeft,
        pool,
        paidLimit: paidLimitFor(settings, ownLimits, bucket, monthly !== undefined),
      };
    });
    const ownLimit = user && user.daily_limit !== null ? Number(user.daily_limit) : null;
    const dailyLimit = ownLimit ?? settings.dailyLimit;
    const paidSpent = days.reduce((total, row) => total + Number(row.paid_spent), 0);
    const balance = Number(user?.balance ?? 0);
    const ownLow = user && user.low_balance !== null ? Number(user.low_balance) : null;
    const lots = user ? await lotsOf(this.db, this.tenant, id, balance, now) : [];
    return {
      id,
      enabled: settings.enabled,
      balance,
      held: 0,
      lots,
      available: Math.min(balance, dailyLimit === null ? Infinity : dailyLimit - paidSpent),
      dailyLimit,
      lowBalance: ownLow ?? settings.lowBalance,
      markupBps: settings.markupBps,
      overrides: {
        allowances: own,
        sharedAllowances: user?.shared_allowances ?? {},
        bucketLimits: ownLimits,
        dailyLimit: ownLimit,
        lowBalance: ownLow,
      },
      today: { day, paidSpent, buckets: today, pools },
      createdAt: user ? Number(user.created_at) : null,
      updatedAt: user ? Number(user.updated_at) : null,
    };
  }

  async update(id: string, input: Record<string, unknown>, existingSql?: Sql, now = Date.now()) {
    endUserInput(id);
    const unknown = Object.keys(input).find(key => !["allowances", "sharedAllowances", "bucketLimits", "dailyLimit", "lowBalance"].includes(key));
    if (unknown) throw new LocalCreditError(400, `Unknown field ${unknown}`);
    const allowances = input.allowances === undefined ? undefined : allowancesInput(input.allowances, true);
    const sharedAllowances = input.sharedAllowances === undefined ? undefined : allowancesInput(input.sharedAllowances, true, "sharedAllowances");
    const bucketLimits = input.bucketLimits === undefined ? undefined : allowancesInput(input.bucketLimits, true, "bucketLimits");
    const dailyLimit = input.dailyLimit === undefined ? undefined : amountInput(input.dailyLimit, "dailyLimit", { nullable: true });
    const lowBalance = input.lowBalance === undefined ? undefined : amountInput(input.lowBalance, "lowBalance", { nullable: true });
    const run = async (sql: Sql) => {
      const user = await lockEndUser(sql, this.tenant, id, now);
      await sql.query(
        "update end_users set allowances = $3, bucket_limits = $4, daily_limit = $5, low_balance = $6, updated_at = $7, shared_allowances = $8 where tenant = $1 and id = $2",
        [
          this.tenant,
          id,
          JSON.stringify(mergeKeys(user.allowances, allowances, "allowance")),
          JSON.stringify(mergeKeys(user.bucket_limits, bucketLimits, "bucket limit")),
          dailyLimit === undefined ? user.daily_limit : dailyLimit,
          lowBalance === undefined ? user.low_balance : lowBalance,
          now,
          JSON.stringify(mergeKeys(user.shared_allowances ?? {}, sharedAllowances, "shared allowance")),
        ],
      );
    };
    if (existingSql) await run(existingSql);
    else await transaction(this.db, run);
  }

  async ledger(id: string, options: LedgerQuery = {}) {
    endUserInput(id);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 50) || 50, 1), 200);
    const where = ["tenant = $1", "end_user = $2"], params: unknown[] = [this.tenant, id];
    const add = (clause: string, value: unknown) => { params.push(value); where.push(clause.replace("?", `$${params.length}`)); };
    if (options.before !== undefined) add("id < ?", options.before);
    if (options.kinds?.length) {
      const kinds = [...new Set(options.kinds)];
      if (kinds.some(kind => !LEDGER_KINDS.includes(kind))) throw new LocalCreditError(400, `kind must be any of ${LEDGER_KINDS.join(", ")}`);
      add("kind = any(?::text[])", kinds);
      if (!kinds.includes("usage")) where.push("kind <> 'usage'");
    }
    if (options.from !== undefined) add("created_at >= ?", options.from);
    if (options.to !== undefined) add("created_at < ?", options.to);
    if (options.bucket !== undefined) add("bucket = ?", bucketInput(options.bucket));
    if (options.moved) where.push("amount <> 0");
    params.push(limit + 1);
    const { rows } = await this.db.query(`select * from end_user_ledger where ${where.join(" and ")} order by id desc limit $${params.length}`, params);
    const entries = rows.slice(0, limit).map(entryView);
    return { entries, ...(rows.length > limit ? { next: entries.at(-1)!.id } : {}) };
  }

  async usage(id: string, query: UsageQuery = {}, now = Date.now()): Promise<LocalEndUserUsage> {
    endUserInput(id);
    const step = query.step ?? "hour";
    if (step !== "hour" && step !== "day") throw new LocalCreditError(400, "step must be hour or day");
    const width = step === "hour" ? 3_600_000 : 86_400_000;
    const to = query.to === undefined ? now : query.to;
    const from = query.from === undefined ? to - (step === "hour" ? 24 * width : 30 * width) : query.from;
    if (from >= to) throw new LocalCreditError(400, "from must be before to");
    const params: unknown[] = [this.tenant, id, from, to, width];
    let bucket = "";
    if (query.bucket !== undefined) {
      if (typeof query.bucket !== "string" || !ALLOWANCE_KEY.test(query.bucket)) throw new LocalCreditError(400, "invalid bucket");
      const prefix = query.bucket.endsWith("*");
      params.push(prefix ? query.bucket.slice(0, -1) : query.bucket);
      bucket = prefix ? " and starts_with(bucket, $6)" : " and bucket = $6";
    }
    const { rows } = await this.db.query(`
      select floor(created_at::numeric / $5) * $5 as at, bucket, metadata->>'call' as call, metadata->>'agent' as agent,
        count(*) as calls, sum(raw) as raw, sum(allowance) as allowance, -sum(amount) as paid, sum(written_off) as written_off
      from end_user_ledger
      where tenant = $1 and end_user = $2 and kind = 'usage' and created_at >= $3 and created_at < $4${bucket}
      group by 1, 2, 3, 4 order by 1, 2, 3, 4`, params);
    return {
      step,
      from,
      to,
      rows: rows.map(row => ({
        at: Number(row.at),
        bucket: row.bucket,
        call: row.call,
        agent: row.agent,
        calls: Number(row.calls),
        raw: Number(row.raw),
        allowance: Number(row.allowance),
        paid: Number(row.paid),
        writtenOff: Number(row.written_off),
      })),
    };
  }

  async days(id: string, options: DaysQuery = {}, now = Date.now()): Promise<{ days: LocalEndUserDay[]; next?: string }> {
    endUserInput(id);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 31) || 31, 1), 100);
    const to = options.to === undefined ? dayAfter(utcDay(now), 1) : dayInput(options.to, "to");
    const from = options.from === undefined ? dayAfter(to, -MAX_DAYS) : dayInput(options.from, "from");
    if (from >= to) throw new LocalCreditError(400, "from must be a day before to");
    const bucket = options.bucket === undefined ? null : bucketInput(options.bucket);
    const { rows } = await this.db.query(`
      with spent as (
        select day, bucket, allowance_spent, paid_spent, written_off from end_user_days
        where tenant = $1 and end_user = $2 and day >= $3::date and day < $4::date and ($5::text is null or bucket = $5) and (allowance_spent <> 0 or paid_spent <> 0 or written_off <> 0)
      ), credited as (
        select (to_timestamp(created_at / 1000.0) at time zone 'UTC')::date as day,
          coalesce(sum(amount) filter (where kind = 'grant'), 0)::bigint as granted, coalesce(-sum(amount) filter (where kind = 'refund'), 0)::bigint as refunded,
          coalesce(sum(amount) filter (where kind = 'adjustment'), 0)::bigint as adjusted, coalesce(-sum(amount) filter (where kind = 'spend'), 0)::bigint as spent,
          coalesce(-sum(amount) filter (where kind = 'expiry'), 0)::bigint as expired, count(*)::int as entries
        from end_user_ledger
        where tenant = $1 and end_user = $2 and kind <> 'usage' and $5::text is null and created_at >= $6 and created_at < $7
        group by 1
      ), picked as (
        select day from spent union select day from credited order by day desc limit $8
      )
      select to_char(p.day, 'YYYY-MM-DD') as day, s.bucket, s.allowance_spent, s.paid_spent, s.written_off, c.granted, c.refunded, c.adjusted, c.spent, c.expired, c.entries
      from picked p left join spent s on s.day = p.day left join credited c on c.day = p.day
      order by p.day desc, s.bucket`,
    [this.tenant, id, from, to, bucket, Date.parse(`${from}T00:00:00Z`), Date.parse(`${to}T00:00:00Z`), limit + 1]);
    const days: LocalEndUserDay[] = [];
    for (const row of rows) {
      let day = days.at(-1);
      if (!day || day.day !== row.day) {
        day = {
          day: row.day,
          freeRaw: 0,
          paidCharged: 0,
          writtenOff: 0,
          granted: Number(row.granted ?? 0),
          refunded: Number(row.refunded ?? 0),
          adjusted: Number(row.adjusted ?? 0),
          spent: Number(row.spent ?? 0),
          expired: Number(row.expired ?? 0),
          entries: Number(row.entries ?? 0),
          buckets: [],
        };
        days.push(day);
      }
      if (row.bucket === null) continue;
      const freeRaw = Number(row.allowance_spent), paidCharged = Number(row.paid_spent), writtenOff = Number(row.written_off);
      day.buckets.push({ bucket: row.bucket, freeRaw, paidCharged, writtenOff });
      day.freeRaw += freeRaw;
      day.paidCharged += paidCharged;
      day.writtenOff += writtenOff;
    }
    const page = days.slice(0, limit);
    return { days: page, ...(days.length > limit ? { next: page.at(-1)!.day } : {}) };
  }

  async post(id: string, input: {
    kind: EntryKind;
    now?: number;
    amount: number;
    key: string;
    reference?: string;
    description?: string;
    metadata?: Record<string, unknown>;
    expiresAt?: number | Date;
    lot?: string;
  }, existingSql?: Sql): Promise<{ entry: LocalLedgerEntry; replayed: boolean }> {
    endUserInput(id);
    const kind = input.kind;
    if (!ENTRY_KINDS.includes(kind)) throw new LocalCreditError(400, `kind must be one of ${ENTRY_KINDS.join(", ")}`);
    const amount = kind === "adjustment" ? amountInput(input.amount, "amount", { min: -MAX_AMOUNT })! : amountInput(input.amount, "amount", { min: 1 })!;
    if (amount === 0) throw new LocalCreditError(400, "amount must not be 0");
    if (typeof input.key !== "string" || !input.key.trim() || input.key.length > 255) throw new LocalCreditError(400, "invalid key");
    const moved = kind === "refund" || kind === "spend" ? -amount : amount;
    const now = input.now ?? Date.now();
    const expiresAtMs = input.expiresAt instanceof Date ? input.expiresAt.getTime() : input.expiresAt;
    if (expiresAtMs !== undefined && (kind !== "grant" || typeof expiresAtMs !== "number" || !Number.isSafeInteger(expiresAtMs) || expiresAtMs <= now || expiresAtMs > now + MAX_LOT_MS)) {
      throw new LocalCreditError(400, "expiresAt must be a future timestamp within 400 days");
    }
    const lots: LotMove | undefined = expiresAtMs !== undefined ? { expiresAt: expiresAtMs } : input.lot !== undefined ? { first: input.lot } : undefined;
    const key = `entry:${input.key}`;
    const run = async (sql: Sql): Promise<{ entry: LocalLedgerEntry; replayed: boolean }> => {
      const user = await lockEndUser(sql, this.tenant, id, now);
      const existing = (await sql.query("select * from end_user_ledger where tenant = $1 and idempotency_key = $2", [this.tenant, key])).rows[0];
      if (existing) {
        const same = existing.end_user === id && existing.kind === kind && Number(existing.amount) === moved && (existing.reference ?? undefined) === input.reference;
        if (!same) throw new LocalCreditError(409, "This key was used for another entry", "IDEMPOTENCY_CONFLICT");
        return { entry: entryView(existing), replayed: true };
      }
      if (kind === "refund" || kind === "spend") {
        const refundable = Math.max(0, Number(user.balance));
        if (amount > refundable) {
          throw new LocalCreditError(
            409,
            kind === "refund"
              ? `A refund may return at most the available balance: ${dollars(refundable)} (balance ${dollars(Number(user.balance))})`
              : `A spend may take at most the available balance: ${dollars(refundable)} (balance ${dollars(Number(user.balance))})`,
            "INSUFFICIENT_BALANCE",
            { refundable, available: refundable },
          );
        }
      }
      const entry = await appendEntry(sql, {
        tenant: this.tenant,
        endUser: id,
        kind,
        amount: moved,
        key,
        reference: input.reference ?? null,
        description: input.description?.trim() ?? null,
        metadata: input.metadata ?? {},
        ...(lots ? { lots } : {}),
      }, Number(user.balance), now);
      return { entry, replayed: false };
    };
    return existingSql ? run(existingSql) : transaction(this.db, run);
  }

  async markLot(id: string, input: { key: string; amount: number; expiresAt: number }, now = Date.now()): Promise<{ lot: LocalLot; replayed: boolean }> {
    endUserInput(id);
    const amount = amountInput(input.amount, "amount", { min: 1 })!;
    if (typeof input.key !== "string" || !input.key.trim() || input.key.length > 255) throw new LocalCreditError(400, "invalid key");
    if (typeof input.expiresAt !== "number" || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now || input.expiresAt > now + MAX_LOT_MS) {
      throw new LocalCreditError(400, "expiresAt must be a future timestamp within 400 days");
    }
    const key = `lot:${input.key}`;
    return transaction(this.db, async sql => {
      const user = await lockEndUser(sql, this.tenant, id, now);
      const view = (row: any): LocalLot => ({
        key: input.key,
        amount: Number(row.amount),
        remaining: Number(row.remaining),
        expiresAt: Number(row.expires_at),
        createdAt: Number(row.created_at),
      });
      const existing = (await sql.query("select * from end_user_lots where tenant = $1 and key = $2", [this.tenant, key])).rows[0];
      if (existing) {
        if (existing.end_user !== id || Number(existing.amount) !== amount || Number(existing.expires_at) !== input.expiresAt) {
          throw new LocalCreditError(409, "This key was used for another lot", "IDEMPOTENCY_CONFLICT");
        }
        return { lot: view(existing), replayed: true };
      }
      const held = Number((await sql.query("select coalesce(sum(remaining), 0)::bigint as held from end_user_lots where tenant = $1 and end_user = $2 and remaining > 0", [this.tenant, id])).rows[0].held);
      const free = Math.max(0, Number(user.balance) - held);
      if (amount > free) {
        throw new LocalCreditError(409, `A lot may be at most the balance no lot holds: ${dollars(free)}`, "INSUFFICIENT_BALANCE", { available: free });
      }
      const row = (await sql.query(
        "insert into end_user_lots (tenant, end_user, key, amount, remaining, expires_at, created_at) values ($1, $2, $3, $4, $4, $5, $6) returning *",
        [this.tenant, id, key, amount, input.expiresAt, now],
      )).rows[0];
      return { lot: view(row), replayed: false };
    });
  }

  async expireDue(limit = 100, now = Date.now()): Promise<number> {
    const { rows } = await this.db.query(
      "select distinct tenant, end_user from end_user_lots where tenant = $1 and remaining > 0 and expires_at <= $2 limit $3",
      [this.tenant, now, limit],
    );
    for (const row of rows) await transaction(this.db, sql => lockEndUser(sql, row.tenant, row.end_user, now));
    return rows.length;
  }

  /**
   * What expireDue would do now, reading through `db` and writing nothing: the people with due lots (`wouldExpirePeople`
   * of them this call, its `limit`), those lots, and what their balances lose (`lostMicroUsd`: expireLots takes at most
   * each person's balance, so a person's loss is the lesser of their due lots and their balance).
   */
  async previewExpireDue(db: Db | Sql, limit = 100, now = Date.now()): Promise<{ people: number; wouldExpirePeople: number; lots: number; lostMicroUsd: number; lostUsd: number }> {
    const { rows: [row] } = await db.query(`
      with due as (
        select l.end_user, count(*)::int as lots, sum(l.remaining) as remaining
        from end_user_lots l where l.tenant = $1 and l.remaining > 0 and l.expires_at <= $2 group by l.end_user)
      select count(*)::int as people, coalesce(sum(d.lots), 0)::int as lots,
        coalesce(sum(least(d.remaining, greatest(coalesce(u.balance, 0), 0))), 0)::bigint as lost
      from due d left join end_users u on u.tenant = $1 and u.id = d.end_user`, [this.tenant, now]);
    const lost = Number(row.lost);
    return { people: row.people, wouldExpirePeople: Math.min(row.people, limit), lots: row.lots, lostMicroUsd: lost, lostUsd: Math.round(lost / 1e4) / 100 };
  }

  async enabled(sql: Sql | Db = this.db): Promise<boolean> {
    return (await sql.query("select enabled from end_user_settings where tenant = $1", [this.tenant])).rows[0]?.enabled === true;
  }

  async refusal(endUser: string, bucket: string, now = Date.now()): Promise<CreditRefusal | undefined> {
    const rem = await this.remaining(endUser, bucket, now);
    return rem.allowed ? undefined : rem.refusal;
  }

  /**
   * Remaining raw USD spendable by `endUser` in `bucket` right now (today's free allowance + paid balance converted back
   * to raw cost via `markupBps`), for passing directly as CamelRun v2's per-run `spendLimitUsd`.
   */
  async remaining(
    endUser: string,
    bucket: string,
    now = Date.now(),
  ): Promise<{ enabled: boolean; allowed: boolean; rawUsd: number; refusal?: CreditRefusal }> {
    const settings = await this.settings();
    if (!settings.enabled) return { enabled: false, allowed: true, rawUsd: Number.POSITIVE_INFINITY };
    const user = (await this.db.query(
      "select u.*, u.balance - least(greatest(0, u.balance), coalesce((select sum(remaining) from end_user_lots where tenant = u.tenant and end_user = u.id and remaining > 0 and expires_at <= $3), 0)) as balance from end_users u where u.tenant = $1 and u.id = $2",
      [this.tenant, endUser, now],
    )).rows[0] ?? { id: endUser, balance: 0, allowances: {}, shared_allowances: {}, bucket_limits: {}, daily_limit: null };
    const monthly = await this.monthlyAllowance(this.db, endUser, user, now, bucket);
    const left = await room(this.db, this.tenant, user, settings, bucket, utcDay(now), monthly);
    if (left.allowanceLeft <= 0 && left.paidRoom <= 0) {
      return { enabled: true, allowed: false, rawUsd: 0, refusal: refusalMessage(endUser, bucket, left) };
    }
    const paidRawMicros = left.paidRoom > 0 ? Math.floor(left.paidRoom * 10_000 / (10_000 + settings.markupBps)) : 0;
    const totalRawMicros = Math.max(1, left.allowanceLeft + paidRawMicros);
    return { enabled: true, allowed: true, rawUsd: totalRawMicros / MICROS };
  }

  async debit(
    endUser: string,
    bucket: string,
    usd: number,
    key = `call:${randomUUID()}`,
    metadata: Record<string, unknown> = {},
    now = Date.now(),
  ): Promise<void> {
    const raw = Math.round(usd * MICROS);
    if (!(raw > 0)) return;
    await transaction(this.db, async sql => {
      if (!await this.enabled(sql)) return;
      await sql.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`end-user-debit:${JSON.stringify([this.tenant, key])}`]);
      if ((await sql.query("select 1 from end_user_ledger where tenant = $1 and idempotency_key = $2", [this.tenant, key])).rowCount) return;
      const day = typeof metadata.usageDay === "string" ? metadata.usageDay : utcDay(now);
      const user = await lockEndUser(sql, this.tenant, endUser, now);
      const settings = await this.settings(sql);
      const monthly = await this.monthlyAllowance(sql, endUser, user, now, bucket);
      const left = await room(sql, this.tenant, user, settings, bucket, day, monthly);
      const covered = Math.min(raw, left.allowanceLeft);
      const uncovered = raw - covered;
      const charged = marked(uncovered, settings.markupBps);
      const paid = Math.min(charged, Math.max(0, left.paidRoom));
      const paidRaw = paid >= charged
        ? uncovered
        : Number(BigInt(paid) * 10_000n / BigInt(10_000 + settings.markupBps));
      const writtenOff = Math.max(0, uncovered - paidRaw);
      await sql.query(`
        insert into end_user_days (tenant, end_user, day, bucket, allowance_spent, paid_spent, written_off)
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (tenant, end_user, day, bucket) do update set
          allowance_spent = end_user_days.allowance_spent + excluded.allowance_spent,
          paid_spent = end_user_days.paid_spent + excluded.paid_spent,
          written_off = end_user_days.written_off + excluded.written_off`,
      [this.tenant, endUser, day, bucket, covered, paid, writtenOff]);
      await appendEntry(sql, {
        tenant: this.tenant,
        endUser,
        kind: "usage",
        amount: paid > 0 ? -paid : 0,
        raw,
        allowance: covered,
        writtenOff,
        bucket,
        key,
        metadata: { ...metadata, day, ...(settings.markupBps ? { markupBps: settings.markupBps } : {}) },
      }, Number(user.balance), now);
    });
  }
}
