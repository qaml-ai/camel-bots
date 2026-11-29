/** Earned credits (docs/rewards.md). Postgres keeps earnings and reservations; camelRun keeps the balance. */
import { hasTransferSchema, neverTransferred } from "./transfer-schema.ts";
import { createHash } from "node:crypto";
import { transaction, type Db, type Sql } from "../db.ts";
import { isSnowflake, snowflakeTime } from "../discord/api.ts";
import { ApiError } from "../api/http.ts";
import { hasRewardBot } from "./referrals.ts";
import { TEAM_SQL, USAGE_SQL } from "../ops/queries.ts";
import { clip } from "../ops/events.ts";
import { limitHit } from "../ops/limit-hits.ts";
import { FREE_CREDIT_DAYS, REWARDS, REWARD_COPY, type RewardsSettings } from "../shared/rewards.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import type { EndUserCredits } from "./credits.ts";
import { microOfCredits } from "./credit-skus.ts";

export interface RewardsOptions extends RewardsSettings {
  db: Db; credits: EndUserCredits; team: string[]; now?: () => Date; ownership?: Ownership;
  // A DM from camelBot only, never email: Discord's OAuth address cannot be used for this (as in referrals.ts).
  notices?: { publicUrl: string; dm: (user: string, text: string, kind?: string) => Promise<void> };
}
interface Reward {
  key: string; user_id: string; kind: string; credits: number; bot: string | null; earned_at: Date;
  month: string | null; granted_at: Date | null;
}
/** A round's bounds (the Workers tick's, src/app/money-tick.ts; the Node timer passes none). */
export interface RewardsRoundOptions {
  /** At most this many scan batches (BATCH events each). */
  scans?: number;
  /** At most this many rewards tried (paid or found not payable), reserved first. */
  pay?: number;
  /** At most this many reward notices per query (immediate and weekly digest). Defaults to DEFAULT_REWARD_NOTICES. */
  notices?: number;
  /** A reward paid this round but earned before this gets no DM: marked notified. */
  staleNoticesBefore?: Date;
}
export interface RewardsRoundResult { scans: number; paid: number; waiting: number; staleNotices: number }
/** What a round would do now (preview), in credits (1 credit = 1 US cent) and USD. */
export interface RewardsPreview {
  /** No cursor yet: the round would start at the latest event and pay for nothing before. */
  launch: boolean;
  /** Events past the cursor, counted up to the scan cap. */
  eventsBehind: number; eventsBehindCapped: boolean;
  monthUsedCredits: number; monthlyCredits: number;
  /** Reserved (promised) rewards unpaid: all paid, cap aside. */
  reservedPays: number; reservedCredits: number;
  /** What this round would pay, reserved first, then waiting ones within the month's budget and the pay cap. */
  wouldPay: number; wouldPayCredits: number; wouldPayUsd?: number;
  /** Due but left for a later round (the cap) or the next month (the budget). */
  waitingPays: number; waitingCredits: number; waitingUsd?: number;
  /** DMs pending now: maker/friend_bot (one each), person/server (one per person, weekly), and those `staleNoticesBefore` would skip. */
  notices: { immediate: number; digestPeople: number; staleSkipped: number };
}
interface Event {
  id: string; bot: string; owner: string | null; user_id: string | null; guild: string | null;
  at: Date; received_at: string | null; transferred: boolean; used: boolean; user_chose: boolean | null;
}
const DAY = 86_400_000;
const SETTLE_MS = 60_000;
const BATCH = 500;
/** Default max notice candidates read per notice query (immediate and weekly digest) in one round. */
export const DEFAULT_REWARD_NOTICES = 40;
/** How many due rewards of each kind (reserved, waiting) a preview reads at most (src/app/money-tick.ts's dry tick). */
const REWARDS_PREVIEW_ROWS = 5_000;
const monthOf = (date: Date) => date.toISOString().slice(0, 7) + "-01";
const nextMonth = (date: Date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
export const rewardPerson = (owner: string, person: string) => createHash("sha256").update(`reward-person-v1:${owner}:${person}`).digest("hex").slice(0, 32);
export const rewardTouch = (person: string) => createHash("sha256").update(`reward-touch-v1:${person}`).digest("hex");
const oldEnough = (person: string, at: Date) => isSnowflake(person) && at.getTime() - snowflakeTime(person) >= REWARDS.accountAgeDays * DAY;
const coveredSql = (user: string) => `($2 = 'on' or ($2 = 'team' and ${TEAM_SQL(user)}))`;

/** Bound the primary-key read before joining. Keep ineligible rows too: the cursor must cross those ids. */
export const rewardsScanSql = (enabled: boolean) => `with batch as materialized (
  select e.id, e.bot, e.user_id, e.guild, e.at, e.user_chose, ${USAGE_SQL("e")} = 'used' as used
  from bot_events e where e.id > $1 order by e.id limit $2
) select e.*, ${enabled ? `coalesce((select x.from_owner from bot_transfers x where x.bot = b.bot and x.outcome = 'accepted'
    and x.ended_at > e.at order by x.ended_at limit 1), b.owner)` : "b.owner"} as owner,
    ${enabled ? `(select max(x.ended_at)::text from bot_transfers x where x.bot = b.bot and x.outcome = 'accepted' and x.ended_at <= e.at)` : "null::text"} as received_at,
    not ${neverTransferred(enabled, "b.bot")} as transferred
  from batch e left join app_bots b on b.bot = e.bot order by e.id`;
export const REWARDS_SCAN_SQL = rewardsScanSql(true);

export class Rewards {
  readonly options: RewardsOptions;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private lease?: Claim;
  constructor(options: RewardsOptions) { this.options = options; }
  private now() { return this.options.now?.() ?? new Date(); }
  covered(user: string): boolean {
    return this.options.mode === "on" || this.options.mode === "team" && (user.startsWith("pw_") || this.options.team.includes(user));
  }
  async summary(user: string) {
    const now = this.now(), enabled = this.covered(user);
    const { rows: [account] } = await this.options.db.query(`select ${hasRewardBot(await hasTransferSchema(this.options.db), "users.id")} as live from users where id = $1`, [user]);
    const base = { enabled, live: !!account?.live, totalCredits: 0, waitingCredits: 0,
      resetsOn: nextMonth(now).toISOString().slice(0, 10),
      people: { ...REWARDS.person, thisMonth: 0, earnedCredits: 0 },
      servers: { ...REWARDS.server, thisMonth: 0, earnedCredits: 0, recent: [] as { name: string; at: string }[] },
      makers: { ...REWARDS.maker, thisMonth: 0, earnedCredits: 0 },
      friendBots: { ...REWARDS.friend_bot, earnedCredits: 0, recent: [] as { name: string; at: string }[] },
      codes: { earnedCredits: 0 } };
    if (!enabled) return base;
    const { rows } = await this.options.db.query(`select kind,
      count(*) filter (where earned_at >= $2 and earned_at < $3)::int as count,
      coalesce(sum(credits) filter (where granted_at is not null), 0)::int as paid,
      coalesce(sum(credits) filter (where granted_at is null), 0)::int as waiting
      from credit_rewards where user_id = $1 group by kind`, [user, `${monthOf(now)}T00:00:00Z`, nextMonth(now)]);
    for (const row of rows) {
      base.totalCredits += row.paid; base.waitingCredits += row.waiting;
      const part = row.kind === "person" ? base.people : row.kind === "server" ? base.servers : row.kind === "maker" ? base.makers : null;
      if (part) { part.thisMonth = row.count; part.earnedCredits = row.paid; }
      if (row.kind === "friend_bot") base.friendBots.earnedCredits = row.paid;
      if (row.kind === "code") base.codes.earnedCredits = row.paid;
    }
    const recent = await this.options.db.query(`select name, earned_at from credit_rewards where user_id = $1 and kind = 'server'
      order by earned_at desc, key desc limit 20`, [user]);
    base.servers.recent = recent.rows.map(row => ({ name: row.name ?? "Unknown server", at: row.earned_at.toISOString() }));
    const friends = await this.options.db.query(`select name, earned_at from credit_rewards
      where user_id = $1 and kind = 'friend_bot' and key = 'friend_bot:' || subject || ':referrer'
      order by earned_at desc, key desc limit 20`, [user]);
    base.friendBots.recent = friends.rows.map(row => ({ name: row.name ?? "Unknown friend", at: row.earned_at.toISOString() }));
    return base;
  }

  async redeem(user: string, input: string): Promise<{ credits: number; waiting: boolean }> {
    if (!this.covered(user)) throw new ApiError(404, "not_found", "Rewards are not available.");
    const code = input.trim().toUpperCase(), key = `code:${code}:${user}`;
    const credits = await transaction(this.options.db, async sql => {
      const { rows: [row] } = await sql.query("select * from reward_codes where code = $1 for update", [code]);
      const { rows: [account] } = await sql.query("select rewards_blocked_at from users where id = $1 for update", [user]);
      if (!account) throw new ApiError(404, "not_found", "Account not found.");
      if (account.rewards_blocked_at) throw new ApiError(403, "rewards_blocked", "Rewards are blocked for this account.");
      if (!row) throw new ApiError(404, "unknown_code", "Code not found.");
      const now = this.now();
      if (row.disabled_at || row.expires_at <= now) throw new ApiError(410, "expired_code", "Code has expired.");
      if ((await sql.query("select 1 from credit_rewards where key = $1", [key])).rowCount)
        throw new ApiError(409, "already_redeemed", "Code already redeemed.");
      if ((await sql.query(`select 1 from credit_rewards where user_id=$1 and kind='code'
        and earned_at >= $2 and earned_at < $3 limit 1`, [user, `${monthOf(now)}T00:00:00Z`, nextMonth(now)])).rowCount) {
        limitHit("code_monthly", null, user, 1);
        throw new ApiError(409, "code_monthly", "You already used a code this month. You can use another one next month.");
      }
      const uses = Number((await sql.query("select count(*) from credit_rewards where kind = 'code' and subject = $1", [code])).rows[0].count);
      if (uses >= row.max_uses) throw new ApiError(409, "code_used_up", "Code has no uses left.");
      await sql.query(`insert into credit_rewards(key,user_id,kind,subject,credits,earned_at)
        values($1,$2,'code',$3,$4,$5)`, [key, user, code, row.credits, now]);
      return row.credits as number;
    });
    try { await this.pay(key); }
    catch (error) { console.error(JSON.stringify({ type: "reward_grant_failed", key, error: clip(error) })); }
    const { rows: [row] } = await this.options.db.query("select granted_at from credit_rewards where key = $1", [key]);
    return { credits, waiting: !row?.granted_at };
  }

  /** One cursor lock serializes scans, including first launch; caps and inserts commit with the cursor. */
  private async scan(): Promise<boolean> {
    return transaction(this.options.db, async sql => {
      const initialized = await sql.query(`insert into credit_rewards_cursor(singleton, event_id)
        select true, coalesce((select id from bot_events order by id desc limit 1), 0)
        on conflict do nothing returning event_id`);
      if (initialized.rowCount) return false; // Launch starts here, without paying for old use.
      const { rows: [cursor] } = await sql.query("select event_id from credit_rewards_cursor where singleton for update");
      const { rows } = await sql.query<Event>(rewardsScanSql(await hasTransferSchema(this.options.db, sql)), [cursor.event_id, BATCH]);
      // Do not jump past a recent lower id to an older higher one. Give out-of-order commits a minute to settle.
      const end = rows.findIndex(row => row.at.getTime() >= this.now().getTime() - SETTLE_MS);
      const mature = end < 0 ? rows : rows.slice(0, end);
      const events = mature.filter(e => e.owner && this.covered(e.owner) && e.user_chose === true && e.used &&
        e.user_id && e.user_id !== e.owner && oldEnough(e.user_id, e.at));
      const owners = [...new Set(events.map(e => e.owner!))].sort();
      // Serialize with a block or an account deletion; unknown/deleted owners earn nothing.
      const accounts = await sql.query("select id, rewards_blocked_at from users where id = any($1::text[]) order by id for update", [owners]);
      const allowed = new Set(accounts.rows.filter(row => !row.rewards_blocked_at).map(row => row.id));
      // A round runs every 15 minutes, so a sign-up often comes before the scan of the use that led to it: go by the times.
      const members = await sql.query("select id, created_at from users where id = any($1::text[])", [[...new Set(events.map(e => e.user_id!))]]);
      const signedUp = new Map<string, Date>(members.rows.map(row => [row.id, row.created_at]));
      const guilds = [...new Set(events.filter(e => allowed.has(e.owner)).map(e => e.guild).filter(Boolean))];
      const servers = await sql.query(`select guild, max(member_count) as members,
        (array_agg(name order by member_count desc nulls last, name))[1] as name from (
          select guild, name, member_count from discord_guilds where guild = any($1::text[])
          union all select guild, name, member_count from app_guilds where guild = any($1::text[])
        ) g group by guild`, [guilds]);
      const byGuild = new Map(servers.rows.map(row => [row.guild, row]));
      for (const event of events) {
        if (!allowed.has(event.owner)) continue;
        const since = signedUp.get(event.user_id!);
        if (!event.received_at && (!since || event.at <= since) && event.at.getTime() >= this.now().getTime() - 30 * DAY) {
          await sql.query(`insert into reward_touches(person,owner,bot,at) values($1,$2,$3,$4)
            on conflict (person) do update set owner=excluded.owner, bot=excluded.bot, at=excluded.at
            where reward_touches.at < excluded.at`, [rewardTouch(event.user_id!), event.owner, event.bot, event.at]);
        }
        await this.earn(sql, event, "person", rewardPerson(event.owner!, event.user_id!), null);
        const server = byGuild.get(event.guild);
        if (server?.members >= REWARDS.server.minMembers) await this.earn(sql, event, "server", event.guild!, server.name);
      }
      if (mature.length) await sql.query("update credit_rewards_cursor set event_id = $1 where singleton", [mature.at(-1)!.id]);
      return rows.length === BATCH && end < 0;
    });
  }
  private async earn(sql: Sql, event: Pick<Event, "owner" | "bot" | "at"> & Partial<Pick<Event, "transferred" | "received_at" | "user_id">>, kind: "person" | "server" | "maker", subject: string, name: string | null) {
    const key = kind === "maker" ? `maker:${subject}` : `${kind}:${event.owner}:${subject}`;
    if ((await sql.query("select 1 from credit_rewards where key = $1", [key])).rowCount) return;
    // Existing person subjects are salted by the earning owner. Compare with that same
    // salt so historical payouts still count without storing a Discord member id.
    if (event.transferred && (await sql.query(`select 1 from credit_rewards where bot = $1 and kind = $2
      and subject = case when $2 = 'person' then left(encode(sha256(convert_to('reward-person-v1:' || user_id || ':' || $3, 'UTF8')), 'hex'), 32)
        else $3 end limit 1`, [event.bot, kind, kind === "person" ? event.user_id : subject])).rowCount) return;
    if (event.received_at && kind !== "maker") {
      const person = kind === "person";
      const { rowCount } = await sql.query(`select 1 from bot_events e where e.bot = $1 and e.at < $2
        and e.${person ? "user_id" : "guild"} = $3 and e.user_chose and ${USAGE_SQL("e")} = 'used'
        ${person ? `union all select 1 from reward_past_people where bot = $1 and first_at < $2
          and person = sha256(convert_to('reward-bot-person:' || $1 || ':' || $3, 'UTF8'))` : ""}
        limit 1`, [event.bot, event.received_at, person ? event.user_id : subject]);
      if (rowCount) return;
    }
    const rule = REWARDS[kind];
    const { rows: [counts] } = await sql.query(`select count(*) filter (where user_id = $1) as owner_count,
      count(*) filter (where bot = $5 and kind in ('person', 'server')) as bot_count from credit_rewards
      where (user_id = $1 or (bot = $5 and kind in ('person', 'server'))) and kind = $2
      and earned_at >= $3 and earned_at < $4`, [event.owner, kind, `${monthOf(event.at)}T00:00:00Z`, nextMonth(event.at), event.bot]);
    if (Number(counts.owner_count) >= rule.cap || Number(counts.bot_count) >= rule.cap) {
      limitHit(kind === "person" ? "reward_people" : kind === "server" ? "reward_servers" : "reward_makers", event.bot, event.owner, rule.cap);
      return;
    }
    await sql.query(`insert into credit_rewards(key, user_id, kind, subject, name, bot, credits, earned_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`, [key, event.owner, kind, subject, name, event.bot, rule.credits, event.at]);
  }

  /** Serialize publication earnings with scans, so every kind's cap and one-time keys hold across nodes. */
  private async publications(): Promise<void> {
    await transaction(this.options.db, async sql => {
      const { rows: [cursor] } = await sql.query<{ event_id: string }>("select event_id from credit_rewards_cursor where singleton for update");
      const now = this.now(), cutoff = new Date(now.getTime() - 30 * DAY);
      await sql.query("delete from reward_touches where at < $1", [cutoff]);
      const enabled = await hasTransferSchema(this.options.db, sql);
      // Do not award a maker reward before the scan has passed that person's sign-up: while events past the cursor
      // remain (a capped backlog or the settling window), a newer pre-signup touch could still be unscanned.
      const { rows: [next] } = cursor
        ? await sql.query<{ at: Date }>("select at from bot_events where id > $1 order by id limit 1", [cursor.event_id])
        : { rows: [] };
      const makersThrough = next ? new Date(Math.min(now.getTime(), next.at.getTime() - SETTLE_MS)) : now;
      const makers = cursor ? await sql.query(`select t.* from users u
        join reward_touches t on t.person = encode(sha256(('reward-touch-v1:' || u.id)::bytea), 'hex')
        where u.created_at >= $1 and u.created_at <= $2 and t.at <= u.created_at and t.owner <> u.id
        and ${hasRewardBot(enabled, "u.id")}
        and ${neverTransferred(enabled, "t.bot", "t.at")}
        and not exists(select 1 from credit_rewards r where r.key = 'maker:' || t.person)
        order by u.created_at, u.id`, [cutoff, makersThrough]) : { rows: [] };
      const friends = await sql.query(`select r.friend, r.referrer, f.name as friend_name, u.name as referrer_name, first.bot
        from referrals r join users f on f.id = r.friend join users u on u.id = r.referrer
        cross join lateral (select b.bot from app_bots b join bot_versions v using(bot)
          where b.owner = r.friend and ${neverTransferred(enabled, "b.bot")} order by v.created_at, b.bot, v.version limit 1) first
        where r.state not in ('void','pending') and (not exists(select 1 from credit_rewards c where c.key = 'friend_bot:' || r.friend || ':friend')
          or not exists(select 1 from credit_rewards c where c.key = 'friend_bot:' || r.friend || ':referrer'))
        order by r.claimed_at, r.friend for update of r`);
      const owners = [...new Set([...makers.rows.map(row => row.owner), ...friends.rows.flatMap(row => [row.friend, row.referrer])])].sort();
      const accounts = await sql.query("select id, rewards_blocked_at from users where id = any($1::text[]) order by id for update", [owners]);
      const allowed = new Set(accounts.rows.filter(row => !row.rewards_blocked_at && this.covered(row.id)).map(row => row.id));
      for (const row of makers.rows) if (allowed.has(row.owner))
        await this.earn(sql, { owner: row.owner, bot: row.bot, at: now }, "maker", row.person, null);
      for (const row of friends.rows) for (const side of ["friend", "referrer"] as const) {
        if (!allowed.has(row[side])) continue;
        await sql.query(`insert into credit_rewards(key,user_id,kind,subject,name,bot,credits,earned_at)
          values($1,$2,'friend_bot',$3,$4,$5,$6,$7) on conflict do nothing`,
        [`friend_bot:${row.friend}:${side}`, row[side], row.friend, row[side === "friend" ? "referrer_name" : "friend_name"], row.bot, REWARDS.friend_bot.credits, now]);
      }
    });
  }

  /** Reserve a month's budget before asking camelRun. All kinds share this lock and this queue. */
  private async reserve(sql: Sql, key: string): Promise<Reward | null | false> {
    await sql.query("select pg_advisory_xact_lock(731947216)");
    // User before reward, as in scans and notice claims: two overlapping rounds must lock in the same order.
    const { rows: [account] } = await sql.query(`select u.id, u.rewards_blocked_at from users u
      join credit_rewards r on r.user_id = u.id where r.key = $1 for update of u`, [key]);
    if (!account || account.rewards_blocked_at || !this.covered(account.id)) return null;
    const { rows: [row] } = await sql.query<Reward>("select * from credit_rewards where key = $1 for update", [key]);
    if (!row || row.granted_at) return null;
    if (row.month) return row;
    const month = monthOf(this.now());
    const used = Number((await sql.query("select coalesce(sum(credits),0) as credits from credit_rewards where month = $1", [month])).rows[0].credits);
    // A concurrent round must not skip an older waiting reward, even when its smaller reward would fit.
    const ahead = Number((await sql.query(`select coalesce(sum(r.credits),0) as credits from credit_rewards r join users u on u.id = r.user_id
      where r.month is null and r.granted_at is null and u.rewards_blocked_at is null and ${coveredSql("r.user_id")}
      and (r.earned_at,r.key) < ($3,$4)`, [this.options.team, this.options.mode, row.earned_at, row.key])).rows[0].credits);
    if (used + ahead + row.credits > this.options.monthlyCredits) {
      limitHit("rewards_budget", null, row.user_id, this.options.monthlyCredits);
      return false;
    }
    await sql.query("update credit_rewards set month = $2 where key = $1", [key, month]);
    return { ...row, month };
  }
  /** `paid` (or `paid_stale` when paid past `staleNoticesBefore`); `nothing` (granted already, blocked, not covered); `full` (the month's budget has no room: the queue stops here). */
  private async pay(key: string, staleNoticesBefore?: Date): Promise<"paid" | "paid_stale" | "nothing" | "full"> {
    const row = await transaction(this.options.db, sql => this.reserve(sql, key));
    if (row === false) return "full";
    if (!row) return "nothing";
    await this.options.credits.grant(row.user_id, { amount: microOfCredits(row.credits), key: `reward:${row.key}`,
      expiresAt: this.now().getTime() + FREE_CREDIT_DAYS * DAY,
      reference: `Earned credits: ${row.kind}`, metadata: { reward: row.key, kind: row.kind } });
    // Mark a backlog reward paid long after it was earned as notified right when it is granted (never touching
    // already-granted person/server rewards that are waiting for their 7-day weekly digest DM).
    const marked = await this.options.db.query<{ stale_notice: boolean }>(
      `update credit_rewards
       set granted_at = $2,
           notified_at = case when kind = 'code' or ($3::timestamptz is not null and earned_at < $3) then $2 else notified_at end
       where key = $1 and granted_at is null
       returning kind <> 'code' and notified_at is not null as stale_notice`,
      [key, this.now(), staleNoticesBefore ?? null],
    );
    if (marked.rowCount) console.log(JSON.stringify({ type: "reward_granted", key, owner: row.user_id, credits: row.credits, month: row.month }));
    return marked.rows[0]?.stale_notice ? "paid_stale" : "paid";
  }
  /**
   * One round. Unbounded on Node (its timer drains the scan and pays everything due); the Workers tick (money-tick.ts)
   * bounds it: `scans` batches of BATCH events, `pay` rewards tried (reserved first), and `staleNoticesBefore`: a reward
   * paid this round that was earned before then is marked notified without a DM (the credits still land).
   */
  async round(options: RewardsRoundOptions = {}): Promise<RewardsRoundResult> {
    const result: RewardsRoundResult = { scans: 0, paid: 0, waiting: 0, staleNotices: 0 };
    for (;;) {
      const more = await this.scan();
      result.scans++;
      if (!more || (options.scans !== undefined && result.scans >= options.scans)) break;
    }
    await this.publications();
    // Retry promises first, even with no budget left. Stop the unreserved queue at the first reward that won't fit:
    // walking the whole waiting ledger every 15 minutes would do quadratic work once the monthly budget is full.
    let tried = 0;
    for (const reserved of [true, false]) {
      let after: { at: Date; key: string } | undefined;
      let full = false;
      for (;;) {
        const due = await this.options.db.query<Reward>(`select r.* from credit_rewards r join users u on u.id = r.user_id
          where r.granted_at is null and (r.month is not null) = $6 and u.rewards_blocked_at is null and ${coveredSql("r.user_id")}
          and ($3::timestamptz is null or (r.earned_at,r.key) > ($3,$4)) order by r.earned_at,r.key limit $5`,
        [this.options.team, this.options.mode, after?.at ?? null, after?.key ?? null, BATCH, reserved]);
        for (const row of due.rows) {
          if (options.pay !== undefined && tried >= options.pay) { result.waiting++; full = true; break; }
          tried++;
          try {
            const outcome = await this.pay(row.key, options.staleNoticesBefore);
            if (outcome === "full") { result.waiting++; full = true; break; }
            if (outcome === "paid" || outcome === "paid_stale") result.paid++;
            if (outcome === "paid_stale") result.staleNotices++;
          }
          catch (error) { console.error(JSON.stringify({ type: "reward_grant_failed", key: row.key, error: clip(error) })); }
        }
        if (full || due.rows.length < BATCH) break;
        const last = due.rows.at(-1)!; after = { at: last.earned_at, key: last.key };
      }
    }
    await this.sendNotices(options.notices);
    return result;
  }

  /**
   * What `round(options)` would do now, reading through `db` (plain reads only) and writing nothing: the events behind
   * the scan's cursor (counted up to the scan cap), the rewards it would pay, reserved (promises) first then the waiting
   * ones in order while the month's budget holds and the pay cap lasts, and the notices pending.
   */
  async preview(db: Db, options: RewardsRoundOptions = {}): Promise<RewardsPreview> {
    const now = this.now(), month = monthOf(now);
    const { rows: [cursor] } = await db.query<{ event_id: string }>("select event_id from credit_rewards_cursor where singleton");
    const scanCap = (options.scans ?? 1_000) * BATCH;
    const { rows: [behind] } = cursor
      ? await db.query<{ n: number }>("select count(*)::int as n from (select 1 from bot_events where id > $1 limit $2) x", [cursor.event_id, scanCap])
      : { rows: [{ n: 0 }] };
    const { rows: [used] } = await db.query<{ credits: string }>("select coalesce(sum(credits),0) as credits from credit_rewards where month = $1", [month]);
    const dueSql = (reserved: boolean) => `select r.key, r.credits, r.earned_at, r.kind from credit_rewards r join users u on u.id = r.user_id
      where r.granted_at is null and (r.month is not null) = ${reserved} and u.rewards_blocked_at is null and ${coveredSql("r.user_id")}
      order by r.earned_at, r.key limit $3`;
    // Up to REWARDS_PREVIEW_ROWS of each list: the cap applies in order below, so what it leaves waiting is counted too.
    const params = [this.options.team, this.options.mode, REWARDS_PREVIEW_ROWS];
    const reserved = (await db.query<{ key: string; credits: number; earned_at: Date; kind: string }>(dueSql(true), params)).rows;
    const waiting = (await db.query<{ key: string; credits: number; earned_at: Date; kind: string }>(dueSql(false), params)).rows;
    const preview: RewardsPreview = {
      launch: !cursor, eventsBehind: behind.n, eventsBehindCapped: behind.n >= scanCap,
      monthUsedCredits: Number(used.credits), monthlyCredits: this.options.monthlyCredits,
      reservedPays: reserved.length, reservedCredits: reserved.reduce((sum, row) => sum + row.credits, 0),
      wouldPay: 0, wouldPayCredits: 0, waitingPays: 0, waitingCredits: 0, notices: { immediate: 0, digestPeople: 0, staleSkipped: 0 },
    };
    let tried = 0, ahead = 0, full = false;
    const stale = (row: { earned_at: Date; kind: string }) => row.kind !== "code" && options.staleNoticesBefore !== undefined && row.earned_at < options.staleNoticesBefore;
    for (const row of reserved) {
      if (options.pay !== undefined && tried >= options.pay) { preview.waitingPays++; preview.waitingCredits += row.credits; continue; }
      tried++; preview.wouldPay++; preview.wouldPayCredits += row.credits;
      if (stale(row)) preview.notices.staleSkipped++;
    }
    for (const row of waiting) {
      // reserve(): the month's grants, plus the waiting rewards ahead of this one in order, plus this one, within the budget.
      if (full || (options.pay !== undefined && tried >= options.pay) || preview.monthUsedCredits + ahead + row.credits > this.options.monthlyCredits) {
        full = true; preview.waitingPays++; preview.waitingCredits += row.credits; continue;
      }
      tried++; ahead += row.credits; preview.wouldPay++; preview.wouldPayCredits += row.credits;
      if (stale(row)) preview.notices.staleSkipped++;
    }
    const { rows: [pending] } = await db.query<{ immediate: number; digest_people: number }>(`select
      count(*) filter (where kind in ('maker','friend_bot'))::int as immediate,
      count(distinct user_id) filter (where kind in ('person','server'))::int as digest_people
      from credit_rewards r where granted_at is not null and notified_at is null and ${coveredSql("r.user_id")}`,
    [this.options.team, this.options.mode]);
    preview.notices.immediate = pending.immediate;
    preview.notices.digestPeople = pending.digest_people;
    preview.wouldPayUsd = preview.wouldPayCredits / 100;
    preview.waitingUsd = preview.waitingCredits / 100;
    return preview;
  }
  private async sendNotices(limit = DEFAULT_REWARD_NOTICES): Promise<void> {
    const { db, notices } = this.options;
    if (!notices) return;
    const cap = Math.max(0, Math.floor(limit));
    if (cap === 0) return;
    const link = new URL("/free-credits", notices.publicUrl).toString();
    const immediate = await db.query(`select key, user_id from credit_rewards where kind in ('maker','friend_bot')
      and granted_at is not null and notified_at is null and ${coveredSql("user_id")} order by granted_at, key limit $3`,
      [this.options.team, this.options.mode, cap]);
    for (const { key, user_id: user } of immediate.rows) {
      if (!this.covered(user)) continue;
      const claimed = await transaction(db, async sql => {
        const { rows: [account] } = await sql.query("select notify_referrals from users where id=$1 for update", [user]);
        const { rows: [row] } = await sql.query(`update credit_rewards set notified_at=$2
          where key=$1 and notified_at is null and granted_at is not null returning kind,credits`, [key, this.now()]);
        return account?.notify_referrals ? row : null;
      });
      if (!claimed) continue;
      const text = claimed.kind === "maker" ? REWARD_COPY.maker(claimed.credits, link)
        : REWARD_COPY.friend_bot(claimed.credits, link, key.endsWith(":friend"));
      try { await notices.dm(user, text, `reward_${claimed.kind}`); }
      catch (error) { console.error(JSON.stringify({ type: "reward_notice_failed", owner: user, channel: "dm", error: clip(error) })); }
    }
    const digestCutoff = new Date(this.now().getTime() - REWARDS.noticeDays * DAY);
    const pending = await db.query(`select r.user_id from (
        select distinct user_id from credit_rewards
        where kind in ('person','server') and granted_at is not null and notified_at is null and ${coveredSql("user_id")}
      ) r
      join users u on u.id = r.user_id
      where not u.notify_referrals or u.rewards_notified_at is null or u.rewards_notified_at <= $3
      order by u.rewards_notified_at asc nulls first, r.user_id
      limit $4`,
      [this.options.team, this.options.mode, digestCutoff, cap]);
    for (const { user_id: user } of pending.rows) {
      if (!this.covered(user)) continue;
      const claimed = await transaction(db, async sql => {
        const { rows: [account] } = await sql.query("select notify_referrals, rewards_notified_at from users where id = $1 for update", [user]);
        if (!account) return null;
        const first = !account.rewards_notified_at, now = this.now();
        if (account.notify_referrals && !first && now.getTime() - account.rewards_notified_at.getTime() < REWARDS.noticeDays * DAY) return null;
        // Claim before sending. Opted out owners' earnings are marked too, so turning notices on never sends a backlog.
        const paid = await sql.query(`update credit_rewards set notified_at = $2 where user_id = $1 and granted_at is not null
          and notified_at is null and kind in ('person','server') returning credits`, [user, now]);
        if (!paid.rowCount) return null;
        await sql.query("update users set rewards_notified_at = $2 where id = $1", [user, now]);
        return account.notify_referrals ? { first, credits: paid.rows.reduce((sum, row) => sum + row.credits, 0) } : null;
      });
      if (!claimed) continue;
      try { await notices.dm(user, (claimed.first ? REWARD_COPY.first : REWARD_COPY.weekly)(claimed.credits, link), claimed.first ? "reward_first" : "reward_weekly"); }
      catch (error) { console.error(JSON.stringify({ type: "reward_notice_failed", owner: user, channel: "dm", error: clip(error) })); }
    }
  }
  start(): void {
    this.timer ??= setInterval(() => { void this.run(); }, 15 * 60_000);
    this.timer.unref();
  }
  stop(): void { clearInterval(this.timer); this.timer = undefined; }
  async settled(): Promise<void> { await this.running; }
  run(): Promise<void> {
    return this.running ??= (async () => {
      const ownership = this.options.ownership;
      if (ownership && (!this.lease || !ownership.holds(this.lease))) {
        const taken = await ownership.acquire("credits:rewards");
        if (!("claim" in taken)) return;
        this.lease = taken.claim;
      }
      await this.round();
    })().catch(error => { console.error(JSON.stringify({ type: "reward_round_failed", error: clip(error) })); })
      .finally(() => { this.running = undefined; });
  }
}
