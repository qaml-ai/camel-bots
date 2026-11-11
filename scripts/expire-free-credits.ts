#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// One-off (2026-11): give existing free balances one end date, after the Free Credits Terms changed. No balance moves
// now: camelRun marks a lot and expires what remains on that date. Live lots (including Plus months) stay as they are.
// All granted, non-test, non-deleted pack credits are assumed unspent and kept. Team accounts are skipped.
//
// Run inside a production task through ECS Exec, with DATABASE_URL, CAMELRUN_API_KEY and CAMELRUN_URL
// already in its environment. OPS_MCP_USERS defaults to the app's team list. Output is totals only, never names, ids
// or credentials. Dry run is the default:
//
//   node --experimental-strip-types scripts/expire-free-credits.ts
//   node --experimental-strip-types scripts/expire-free-credits.ts --apply --expires 2026-12-10T18:00:00Z
//
// Choose an ISO date-time 30 days after the intended run; --expires must be 1–60 days ahead. A dry run without it
// previews FREE_CREDIT_DAYS from now. --concurrency defaults to 4. Reuse the same expiry when retrying: each person's
// key is fixed (free-credits-2026-11:<owner>), so an earlier mark is counted as done, never replaced or extended.
import { OPS_MCP_USERS } from "../src/ops/mcp.ts";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { Agents } from "@camelai/run";
import { CamelRun, CamelRunError, lotsOf, type CamelRunConfig } from "../src/app/camelrun.ts";
import { freeCreditsToMark } from "../src/app/credits.ts";
import { CREDIT_MICRO_USD } from "../src/app/credit-skus.ts";
import { FREE_CREDIT_DAYS } from "../src/shared/rewards.ts";

/** Run the one-off with the task's database and camelRun connection; return the number of failures. */
export async function expireFreeCredits({ db, config, team, apply, concurrency, expiresAt, log = console.log }: {
  db: Pick<pg.Pool, "query">; config: CamelRunConfig; team: ReadonlySet<string>;
  apply: boolean; concurrency: number; expiresAt: number; log?: (line: string) => void;
}): Promise<number> {
  const camelRun = new CamelRun(config);
  const endUsers = new Agents(config).endUsers;
  const counts = { read: 0, team: 0, nothing: 0, buyers: 0, protected: 0, marked: 0, markedAmount: 0, already: 0, gone: 0, moved: 0, failed: 0 };
  const amounts: number[] = [];
  const failures = new Map<string, number>();
  const statusOf = (error: unknown) => (error as { status?: number } | null)?.status || null;
  function failed(phase: string, error: unknown) {
    counts.failed++;
    const key = `${phase}, status ${statusOf(error) ?? "no HTTP answer"}`;
    failures.set(key, (failures.get(key) ?? 0) + 1);
  }

  /** Reads and idempotent marks: five attempts, respecting Retry-After on 429/503. */
  async function retry<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await work(); }
      catch (error) {
        const status = statusOf(error);
        if (attempt >= 5 || (status !== null && status !== 429 && status !== 503)) throw error;
        await new Promise(resolve => setTimeout(resolve, (error as CamelRunError).retryAfterMs ?? 1_000 * 2 ** attempt));
      }
    }
  }

  async function snapshot(owner: string) {
    const user = await retry(() => camelRun.endUser(owner, [], AbortSignal.timeout(30_000)));
    // Read purchases after the balance, so a newly completed pack grant is protected too.
    const { rows: [row] } = await db.query<{ bought: string }>(`select coalesce(sum(credits), 0) as bought from credit_purchases
      where owner=$1 and product <> 'plan' and not test and not deleted and granted_at is not null`, [owner]);
    const bought = Number(row!.bought) * CREDIT_MICRO_USD;
    const lots = lotsOf(user);
    return { bought, lots, free: freeCreditsToMark(user.balance, lots, bought, Date.now()) };
  }

  async function person(owner: string) {
    if (team.has(owner) || owner.startsWith("pw_")) { counts.team++; return; }
    let phase = "read";
    try {
      const key = `free-credits-2026-11:${owner}`;
      const current = await snapshot(owner);
      counts.read++;
      if (current.bought > 0) { counts.buyers++; counts.protected += current.bought; }
      if (current.lots.some(lot => lot.key === key)) { counts.already++; return; }
      let free = current.free;
      if (free < CREDIT_MICRO_USD) { counts.nothing++; return; }
      amounts.push(free);
      if (!apply) return;
      phase = "mark";
      for (let attempt = 1; ; attempt++) {
        try {
          const result = await retry(() => camelRun.markLot(owner, { key, amount: free, expiresAt }));
          if (result.replayed) counts.already++;
          else { counts.marked++; counts.markedAmount += result.lot.amount; }
          return;
        } catch (error) {
          if (error instanceof CamelRunError && error.status === 409) {
            if (error.code === "IDEMPOTENCY_CONFLICT") { counts.already++; return; }
            if (error.code === "INSUFFICIENT_BALANCE" && Number.isFinite(error.available)) {
              free = Math.min(free, error.available!);
              if (free < CREDIT_MICRO_USD) { counts.moved++; return; }
              // available includes bought credit. Recheck the free portion before retrying so it stays protected.
              const fresh = await snapshot(owner);
              if (fresh.lots.some(lot => lot.key === key)) { counts.already++; return; }
              free = Math.min(free, fresh.free);
              if (free < CREDIT_MICRO_USD) { counts.moved++; return; }
              if (attempt < 5) continue;
            }
          }
          throw error;
        }
      }
    } catch (error) {
      if (statusOf(error) === 404) counts.gone++;
      else failed(phase, error);
    }
  }

  log(`${apply ? "apply" : "dry run"}: expiry ${new Date(expiresAt).toISOString()}, concurrency ${concurrency}`);
  try {
    for (let after: string | undefined; ;) {
      const page = await retry(() => endUsers.list({ limit: 200, ...(after ? { after } : {}) }));
      // The list carries each balance: nobody at or below zero has free credit to mark, so only holders are read.
      const queue = page.endUsers.filter(user => {
        if (Number(user.balance) > 0) return true;
        counts.nothing++;
        return false;
      });
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        for (let user = queue.shift(); user; user = queue.shift()) await person(user.id);
      }));
      if (!page.next || !page.endUsers.length) break;
      if (page.next === after) throw new Error("Pagination did not advance");
      after = page.next;
    }
  } catch (error) {
    failed("list", error);
  }

  amounts.sort((a, b) => a - b);
  const credits = (micro: number) => micro / CREDIT_MICRO_USD;
  const middle = Math.floor(amounts.length / 2);
  const median = amounts.length ? (amounts.length % 2 ? amounts[middle]! : (amounts[middle - 1]! + amounts[middle]!) / 2) : 0;
  log(`people read ${counts.read}, skipped as team ${counts.team}, nothing to mark ${counts.nothing}, gone (404) ${counts.gone}`);
  log(`buyers protected ${counts.buyers}, protected pack credits ${credits(counts.protected)} (all qualifying purchases assumed unspent)`);
  log(`people to mark ${amounts.length}, credits to mark: total ${credits(amounts.reduce((sum, amount) => sum + amount, 0))}, median ${credits(median)}, 90th percentile ${credits(amounts[Math.ceil(amounts.length * 0.9) - 1] ?? 0)}, max ${credits(amounts.at(-1) ?? 0)}`);
  if (apply) log(`marked ${counts.marked}, marked credits ${credits(counts.markedAmount)}, already done ${counts.already}, nothing left after balance moved ${counts.moved}, failed ${counts.failed}`);
  else log(`dry run: nothing changed. Already done ${counts.already}, failed ${counts.failed}. Run again with --apply --expires <ISO date-time>.`);
  for (const [status, count] of failures) log(`failed ${count}: ${status}`);
  return counts.failed;
}

export const expiryTeam = (value?: string) => new Set(value ? value.split(",").map(id => id.trim()).filter(Boolean) : OPS_MCP_USERS);

async function main() {
  const DAY = 86_400_000;
  const now = Date.now();
  const fail = (message: string): never => { console.error(message); process.exit(2); };
  const args = (() => {
    try {
      return parseArgs({ options: { apply: { type: "boolean" }, expires: { type: "string" }, concurrency: { type: "string" } } }).values;
    } catch {
      return fail("Usage: scripts/expire-free-credits.ts [--apply --expires <ISO date-time>] [--concurrency <positive integer>]");
    }
  })();
  const apply = args.apply === true;
  const concurrency = Number(args.concurrency ?? 4);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) fail("--concurrency must be a positive integer");
  if (apply && !args.expires) fail("--expires <ISO date-time> is required with --apply");
  const expiresAt = args.expires === undefined ? now + FREE_CREDIT_DAYS * DAY : Date.parse(args.expires);
  if (args.expires !== undefined && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(args.expires)
    || !Number.isFinite(expiresAt) || expiresAt < now + DAY || expiresAt > now + 60 * DAY)) {
    fail("--expires must be an ISO date-time with a timezone, 1 to 60 days ahead");
  }
  const connectionString = process.env.DATABASE_URL ?? fail("Set DATABASE_URL");
  const apiKey = process.env.CAMELRUN_API_KEY ?? fail("Set CAMELRUN_API_KEY");
  const team = expiryTeam(process.env.OPS_MCP_USERS);
  const config = { url: process.env.CAMELRUN_URL ?? "https://run.camelai.com", apiKey };
  const db = new pg.Pool({ connectionString, max: concurrency, connectionTimeoutMillis: 5_000, query_timeout: 30_000 });
  let poolFailed = false;
  db.on("error", () => { poolFailed = true; });
  try {
    const failed = await expireFreeCredits({ db, config, team, apply, concurrency, expiresAt });
    process.exitCode = failed || poolFailed ? 1 : 0;
  } finally {
    await db.end();
  }
  if (poolFailed) { console.error("failed: database, no HTTP answer"); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Errors here must not print a connection string, response body, name or id.
  await main().catch(() => { console.error("failed: setup or database, no HTTP answer"); process.exitCode = 1; });
}
