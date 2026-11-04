import type { EndUser, EndUsers } from "@camelai/run";
import { transaction, type Db } from "../db.ts";
import { withBotOwnerLock } from "./bot-owner-lock.ts";
import { botPrincipal } from "./teams.ts";

type Pool = { bot: string; day: string; bot_allowance: string; decide_allowance: string; subject: string; dirty: boolean };
type Amounts = { bot: number; decide: number };
type Options = {
  db: Db; endUsers: EndUsers; buckets(bot: string): { botBucket: string; decideBucket: string };
  allowances(subject: string): Promise<Amounts>;
  resumed(subject: string): Promise<void>;
  now?: () => number;
};
const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

/** One free pool per bot, while every usage/paid entry remains on its real payer.
 * Call move while holding the bot admission lock, after draining its old agents.
 * The durable dirty mark precedes runtime writes: a failed move or a lost answer
 * is repaired from actual usage, never by adding the old remainder again. */
export class BotFreePools {
  readonly options: Options;
  constructor(options: Options) { this.options = options; }

  private now() { return (this.options.now ?? Date.now)(); }

  async move(bot: string, from: string, to: string): Promise<void> {
    await this.allocate(bot, from, to, false);
  }

  /** Recover unfinished updates and refresh moved bots' pools on the next UTC day. */
  async refresh(): Promise<void> {
    const { db } = this.options;
    const rows = (await db.query<{ bot: string }>("select bot from bot_free_pools where dirty or day <> $1::date order by bot", [dayOf(this.now())])).rows;
    for (const { bot } of rows) await this.reconcile(bot);
  }

  async reconcile(bot: string): Promise<void> {
    const { db } = this.options;
    await withBotOwnerLock(db, bot, async () => {
      const exists = (await db.query("select 1 from bot_free_pools where bot=$1", [bot])).rowCount;
      if (!exists) return;
      const current = await botPrincipal(db, bot);
      await this.allocate(bot, current.subject, current.subject, true);
    });
  }

  private async allocate(bot: string, from: string, to: string, committed: boolean): Promise<void> {
    const { db, endUsers, buckets, allowances } = this.options;
    const day = dayOf(this.now()), names = buckets(bot), keys = [names.botBucket, names.decideBucket];
    // First capture the actual configured entitlement, before installing exact
    // bucket overrides. On later days derive it from the principal's policy,
    // since yesterday's exact override intentionally remains restrictive.
    let row = (await db.query<Pool>("select *,day::text from bot_free_pools where bot=$1", [bot])).rows[0];
    let initial: Amounts | undefined;
    if (!row) {
      const account = await endUsers.get(from, { buckets: keys });
      this.sameDay(account, day);
      initial = {
        bot: account.today.buckets.find(bucket => bucket.bucket === names.botBucket)!.allowance,
        decide: account.today.buckets.find(bucket => bucket.bucket === names.decideBucket)!.allowance,
      };
    } else if (row.day !== day) initial = await allowances(from);
    row = await transaction(db, async sql => {
      if (!row) await sql.query("insert into bot_free_pools(bot,day,bot_allowance,decide_allowance,subject) values($1,$2,$3,$4,$5) on conflict(bot) do nothing", [bot, day, initial!.bot, initial!.decide, from]);
      if (row && row.day !== day) await sql.query("update bot_free_pools set day=$2,bot_allowance=$3,decide_allowance=$4 where bot=$1", [bot, day, initial!.bot, initial!.decide]);
      await sql.query("insert into bot_free_pool_subjects(bot,subject) values($1,$2),($1,$3) on conflict do nothing", [bot, from, to]);
      await sql.query("update bot_free_pools set subject=$2,dirty=true where bot=$1", [bot, to]);
      return (await sql.query<Pool>("select *,day::text from bot_free_pools where bot=$1 for update", [bot])).rows[0];
    });
    const subjects = (await db.query<{ subject: string }>("select subject from bot_free_pool_subjects where bot=$1 order by subject", [bot])).rows.map(item => item.subject);
    // Fence first, then read: a previous payer cannot reserve a new free call
    // between our usage snapshot and the grant to the new payer. Existing holds
    // are counted conservatively, including paid holds (the API combines them).
    for (const subject of subjects) await endUsers.update(subject, { allowances: { [names.botBucket]: 0, [names.decideBucket]: 0 } });
    const accounts = await Promise.all(subjects.map(subject => endUsers.get(subject, { buckets: keys })));
    for (const account of accounts) this.sameDay(account, day);
    if (dayOf(this.now()) !== day) throw new Error("The UTC day changed while moving the free pool; retry the move");
    const target = accounts[subjects.indexOf(to)];
    const grants = Object.fromEntries(keys.map((key, index) => {
      const amount = index === 0 ? Number(row.bot_allowance) : Number(row.decide_allowance);
      const used = accounts.map(account => account.today.buckets.find(bucket => bucket.bucket === key)!);
      const consumed = used.reduce((sum, bucket) => sum + bucket.allowanceSpent + bucket.held, 0);
      const own = target.today.buckets.find(bucket => bucket.bucket === key)!;
      return [key, Math.min(amount, own.allowanceSpent + own.held + Math.max(0, amount - consumed))];
    }));
    await endUsers.update(to, { allowances: grants });
    await this.options.resumed(to);
    // A held call may later release some reservation. Keep reconciling until it
    // settles so that conservative reservations do not consume the whole day.
    const holds = accounts.some(account => account.today.buckets.some(bucket => keys.includes(bucket.bucket) && bucket.held > 0));
    if (committed) await db.query("update bot_free_pools set dirty=$4 where bot=$1 and subject=$2 and day=$3::date", [bot, to, day, holds]);
  }

  private sameDay(account: EndUser, day: string) {
    if (account.today.day !== day) throw new Error("The UTC day changed while reading the free pool; retry the move");
  }
}
