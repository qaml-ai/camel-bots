import { agentNotice } from "@camelai/run";
import type { Db } from "../db.ts";
import type { CamelRun, UsageDay } from "../app/camelrun.ts";
import { runHistoryPass, type BackfillOptions, type BackfillResult, type HistoryPass } from "./activity.ts";
import { clip } from "./events.ts";
import { TEAM_SQL, USAGE_SQL } from "./queries.ts";
import { previewSpent } from "../app/ai.ts";
import { BUILDER_BUCKET, bucketSpent, type EndUserCredits } from "../app/credits.ts";

/**
 * What camelBots' AI costs, and who and what it goes to, for the team's dashboard (the ops tool `spend`;
 * docs/operations/observability.md, "Spend"; migrations/066_spend.sql). Money, days, names and ids only: never a prompt,
 * a reply or anything else anyone wrote.
 *
 * camelRun's own meter (GET /v1/usage, kept in camelrun_usage_daily) is the day's total: the whole tenant's, per model,
 * with no word of which agent spent it. What it went to comes from our own records, each dollar in one of them:
 *  - camel-builder: a person's builder turns and its workers' (builder_spend_daily), read from their agent's spend
 *    limit, which camelRun counts and which is set afresh each day (Builder.admit), so it is read before it resets.
 *  - previews: a person's test runs' AI, ctx.ai and their preview agents' turns (builder_preview_spend), and the pictures
 *    their camel-builder drew (draw_picture charges them on the same row).
 *  - bots: each bot's own AI in production, ctx.ai and its agents' turns (bot_ai_spend).
 *  - the profiler (profiler_spend_daily), reading published bots for the dashboard.
 * The rest of the day's total is "other" ("not matched to anyone"): staging's and dev's, which share the tenant; turns
 * read too late; days before a record began. Our records can come to more than camelRun's meter for a day (a turn
 * that crosses midnight, a catalog estimate against the provider's price): never a negative "other", but `over_usd`.
 */

/** Today, as a UTC date, in SQL. */
const UTC_TODAY = "(now() at time zone 'utc')::date";
/** What the tool answers: to a hundredth of a cent. */
const round = (usd: number) => Math.round(usd * 1e4) / 1e4;
/** What is kept: to a millionth of a dollar, as camelRun prices a response. */
const micro = (usd: number) => Math.round(usd * 1e6) / 1e6;
const num = (value: unknown) => Number(value ?? 0) || 0;

// --- Capture: camel-builder's spend, before its daily limit resets ---

/**
 * A reading of the owner's camel-builder spend for `day` (YYYY-MM-DD) on `agent`: `usd`, that agent's day so far (what
 * its limits set earlier that day counted, and what its current one counts now). Kept only while their builder_agents
 * row still says that day and agent (a reading taken just before a new day's limit reset is still that day's), and only
 * when it is the highest: an agent's day only grows (a person's day is the sum of their agents'). It replaces a day
 * rebuilt from history or closed unread. `closed`: the day is over and this is its last. With `read` false, the day is
 * closed without a reading ('unread', what earlier limits counted): it never lowers or replaces a reading or a rebuilt
 * day. Never throws: a failed write is logged, and whoever called goes on (a message is never held up by it).
 */
export async function recordBuilderSpend(db: Db, owner: string, agent: string, day: string, usd: number, options: { closed?: boolean; read?: boolean } = {}): Promise<void> {
  try {
    await db.query(`
      insert into builder_spend_daily (owner, day, agent, usd, source, closed)
      select $1, $2::date, $5, $3, $6, $4 from builder_agents a where a.owner = $1 and a.spend_day = $2::date and a.spend_agent = $5
      on conflict (owner, day, agent) do update set
        usd = case
          when excluded.source = 'limit' and builder_spend_daily.source <> 'limit' then excluded.usd
          when excluded.source = builder_spend_daily.source then greatest(builder_spend_daily.usd, excluded.usd)
          else builder_spend_daily.usd end,
        source = case when excluded.source = 'limit' then 'limit' else builder_spend_daily.source end,
        closed = builder_spend_daily.closed or excluded.closed, updated_at = now()`,
    [owner, day, micro(Math.max(0, usd)), options.closed ?? false, agent, options.read === false ? "unread" : "limit"]);
  } catch (error) {
    console.error(JSON.stringify({ type: "builder_spend_record_failed", owner, error: clip(error, 200) }));
  }
}

/** Every limit, in one place; docs/operations/observability.md explains each. */
export const SPEND_LIMITS = Object.freeze({
  /** A day is closed this long after UTC midnight: a turn running across it goes on counting on its limit. */
  closeAfterMs: 2 * 60_000,
  /** People writing to camel-builder this recently have today's spend read each round. */
  activeMs: 20 * 60_000,
  /** Agents read in a round, at most (`delayMs` apart): the first rounds after a release close everyone's last day. */
  perRound: 100,
  delayMs: 100,
  /** A day whose read keeps being refused (a 4xx but 429) is closed unread once it is this many days old. */
  giveUpDays: 3,
  /** How long a new day's first message waits, at most, for the day before's reading (Builder.admit). */
  closeReadMs: 1_000,
});

export interface CaptureOptions {
  signal?: AbortSignal;
  perRound?: number;
  delayMs?: number;
  /**
   * With end-user credits (src/app/credits.ts): what a person's camel-builder spent today as camelRun counts it
   * (creditBuilderSpent), read instead of their agent's limit, which they have none of. camelRun answers for today only,
   * so a day that is over closes on its last reading. `covers`: whose (END_USER_CREDITS_OWNERS); everyone's without it.
   */
  credit?: (owner: string, signal?: AbortSignal) => Promise<number>;
  covers?: (owner: string) => boolean;
}

/**
 * With end-user credits: what the owner's camel-builder spent today, for the dashboard's builder_spend_daily. camelRun
 * counts their builder's turns, its workers', drawings, pictures described and previews' AI in one bucket ("builder");
 * previews and drawings keep their own row (builder_preview_spend), so they are taken out here, as without credits.
 */
export async function creditBuilderSpent(db: Db, credits: EndUserCredits, owner: string, signal?: AbortSignal): Promise<number> {
  const [user, previews] = await Promise.all([credits.today(owner, [BUILDER_BUCKET], signal), previewSpent(db, owner)]);
  return Math.max(0, bucketSpent(user, BUILDER_BUCKET) - previews);
}

/**
 * The watcher's part (on its lease, src/ops/watcher.ts), each round: read the spend limits camelRun counts for camel-
 * builder, so no day is lost (Builder.admit reads it as each message comes, and the day before's just before a new
 * day's first message resets it). First the days that are over (SPEND_LIMITS.closeAfterMs past midnight) and not
 * closed: each person's last day, read once and closed; then today's of those writing now (the last `activeMs`). A
 * reading is kept only while their row still says that day and agent (recordBuilderSpend), so one taken as their new
 * day began counts for nothing. An agent camelRun no longer has closes its day unread; a 429, a 5xx, a timeout or a
 * network failure ends the round and closes nothing (the next round goes on); a refusal (another 4xx) leaves the day to
 * the next round, and closes it unread once it is `giveUpDays` old. Stops between reads on `signal`.
 */
export async function captureBuilderSpend(db: Db, read: (agent: string, signal?: AbortSignal) => Promise<number | null>, options: CaptureOptions = {}) {
  const perRound = options.perRound ?? SPEND_LIMITS.perRound;
  const done = { closed: 0, read: 0, failed: 0 };
  const { rows: over } = await db.query(`
    select a.owner, a.spend_agent as agent, to_char(a.spend_day, 'YYYY-MM-DD') as day, a.spend_before,
      a.spend_day < ${UTC_TODAY} - $3::int as stale, true as closing
    from builder_agents a
    where a.spend_agent is not null and a.spend_day < ((now() - make_interval(secs => $2)) at time zone 'utc')::date
      and not exists (select 1 from builder_spend_daily s where s.owner = a.owner and s.day = a.spend_day and s.agent = a.spend_agent and s.closed)
    order by a.spend_day desc, a.owner limit $1`, [perRound, SPEND_LIMITS.closeAfterMs / 1000, SPEND_LIMITS.giveUpDays]);
  const { rows: active } = await db.query(`
    select a.owner, a.spend_agent as agent, to_char(a.spend_day, 'YYYY-MM-DD') as day, a.spend_before, false as stale, false as closing
    from builder_agents a
    where a.spend_agent is not null and a.spend_day = ${UTC_TODAY}
      and exists (select 1 from builder_sends s where s.owner = a.owner and s.at > now() - make_interval(secs => $2))
    order by a.owner limit $1`, [Math.max(0, perRound - over.length), SPEND_LIMITS.activeMs / 1000]);
  /** Unread: the highest reading kept, or what earlier limits that day counted (the history pass may rebuild it). */
  const closeUnread = (row: any) => recordBuilderSpend(db, row.owner, row.agent, row.day, num(row.spend_before), { closed: true, read: false });
  for (const [index, row] of [...over, ...active].entries()) {
    if (options.signal?.aborted) break;
    if (index) await new Promise(resolve => setTimeout(resolve, options.delayMs ?? SPEND_LIMITS.delayMs));
    const credit = options.credit && (options.covers?.(row.owner) ?? true) ? options.credit : undefined;
    if (credit && row.closing) {
      await closeUnread(row);
      done.closed++;
      continue;
    }
    let spent: number | null;
    try {
      spent = credit ? await credit(row.owner, options.signal) : await read(row.agent, options.signal);
    } catch (error) {
      done.failed++;
      const status = (error as { status?: number }).status ?? 0;
      console.error(JSON.stringify({ type: "builder_spend_read_failed", owner: row.owner, day: row.day, status: status || null, error: clip(error, 200) }));
      // camelRun busy or unreachable (no status: a timeout, a network failure): nothing is closed, the next round goes on.
      if (!status || status === 429 || status >= 500 || options.signal?.aborted) break;
      if (row.closing && row.stale) { await closeUnread(row); done.closed++; }
      continue;
    }
    if (spent === null) {
      if (row.closing) { await closeUnread(row); done.closed++; }
      continue;
    }
    await recordBuilderSpend(db, row.owner, row.agent, row.day, num(row.spend_before) + spent, { closed: row.closing });
    done.read++;
    if (row.closing) done.closed++;
  }
  if (done.read || done.closed || done.failed) console.log(JSON.stringify({ type: "metric", name: "builder_spend_capture", ...done }));
  return done;
}

// --- Capture: camelRun's own meter ---

/** ops_state's key for what camelRun's meter has been read back to: { from: YYYY-MM-DD, at }. */
export const USAGE_KEY = "camelrun_usage";
/** Once, the meter is read this far back (camelRun's most), apart from the rounds' reads (backfillUsage). */
export const USAGE_YEAR_DAYS = 365;

/** What each round reads of camelRun's meter: the month so far, and yesterday at least (its last minutes on the 1st). */
export const usageMonthDays = (now = new Date()) => Math.max(2, now.getUTCDate());

/** The first day a read of `days` back from `now` covers (YYYY-MM-DD). */
const firstDay = (days: number, now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1))).toISOString().slice(0, 10);

/** A real calendar day, YYYY-MM-DD (not 2026-02-30, which Postgres refuses as a date). */
const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\d$/.test(value)
  && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

/**
 * camelRun's meter as read (`days` back from `now`'s UTC day, today's included), kept per day, model and kind: a row read
 * again is replaced (today's grows). Rows that aren't a real day, model and kind are left out, and any the answer has
 * twice are summed first. The first day read is kept too (USAGE_KEY), so a day before it is unknown, and a day after it
 * with no rows cost nothing.
 */
export async function saveUsage(db: Db, rows: UsageDay[], days: number, now = new Date()): Promise<void> {
  const first = firstDay(days, now);
  const summed = new Map<string, UsageDay>();
  for (const row of rows) {
    if (!isDay(row?.day) || typeof row.model !== "string" || typeof row.kind !== "string") continue;
    const key = JSON.stringify([row.day, row.model, row.kind]);
    const kept = summed.get(key);
    const add = (field: keyof UsageDay) => num(kept?.[field]) + num(row[field]);
    summed.set(key, {
      day: row.day, model: row.model, kind: row.kind, cost: add("cost"), platformCost: add("platformCost"), responses: add("responses"),
      input: add("input"), output: add("output"), cacheRead: add("cacheRead"), cacheWrite: add("cacheWrite"),
    });
  }
  const valid = [...summed.values()];
  const column = (value: (row: UsageDay) => unknown) => valid.map(value);
  await db.query(`
    with kept as (
      insert into camelrun_usage_daily (day, model, kind, responses, input, output, cache_read, cache_write, cost, platform_cost, updated_at)
      select * , now() from unnest($1::date[], $2::text[], $3::text[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[], $9::numeric[], $10::numeric[])
      on conflict (day, model, kind) do update set responses = excluded.responses, input = excluded.input, output = excluded.output,
        cache_read = excluded.cache_read, cache_write = excluded.cache_write, cost = excluded.cost, platform_cost = excluded.platform_cost, updated_at = now()
      where (camelrun_usage_daily.cost, camelrun_usage_daily.responses, camelrun_usage_daily.platform_cost) is distinct from (excluded.cost, excluded.responses, excluded.platform_cost)
    )
    insert into ops_state (key, value, updated_at) values ($11, jsonb_build_object('from', $12::text, 'at', $13::text)::text, now())
    on conflict (key) do update set updated_at = now(), value = jsonb_build_object(
      'from', least(coalesce(ops_state.value::jsonb->>'from', $12::text), $12::text), 'at', $13::text)::text`, [
    column(row => row.day), column(row => row.model), column(row => row.kind),
    column(row => Math.round(num(row.responses))), column(row => Math.round(num(row.input))), column(row => Math.round(num(row.output))),
    column(row => Math.round(num(row.cacheRead))), column(row => Math.round(num(row.cacheWrite))), column(row => num(row.cost)), column(row => num(row.platformCost)),
    USAGE_KEY, first, now.toISOString(),
  ]);
}

/**
 * Once, in the watcher's background work (never holding up its checks or the cap's reading): camelRun's meter a year
 * back, all it keeps. Due until a read has covered that far (USAGE_KEY's `from`); a failed one is tried again next round.
 * Whether it read.
 */
export async function backfillUsage(db: Db, read: (days: number) => Promise<UsageDay[]>, now = new Date()): Promise<boolean> {
  const { rows: [row] } = await db.query("select value from ops_state where key = $1", [USAGE_KEY]);
  let from: string | null = null;
  try { from = row ? (JSON.parse(row.value).from ?? null) : null; } catch { /* read again */ }
  if (from && from <= firstDay(USAGE_YEAR_DAYS, now)) return false;
  await saveUsage(db, await read(USAGE_YEAR_DAYS), USAGE_YEAR_DAYS, now);
  return true;
}

// --- Backfill: camel-builder's days before they were read, from its history ---

/** ops_state's key for the spend backfill (runHistoryPass): its progress and claim, `done` once over. */
export const SPEND_BACKFILL_KEY = "builder_spend_backfill";

/**
 * What a history message cost: a model response's (`usage.cost.total`), or what a worker's notification says it spent
 * (`usage.costUsd`, with its sub-agents' and images'): camelRun rolls a worker's spend into camel-builder's limit then.
 * Compactions and transcribed audio aren't in the history, so a day rebuilt from it can read a little low.
 */
export function historyCost(message: any): number {
  if (message?.role === "assistant") {
    const total = message.usage?.cost?.total;
    return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : 0;
  }
  const notice = agentNotice(message);
  if (notice?.kind !== "notification" || !notice.usage) return 0;
  const usage = notice.usage as Record<string, unknown>;
  const usd = ["costUsd", "subagentCostUsd", "imageCostUsd"].reduce((sum, key) => sum + (typeof usage[key] === "number" && Number.isFinite(usage[key]) ? Number(usage[key]) : 0), 0);
  return usd > 0 ? usd : 0;
}

/**
 * camel-builder's spend per UTC day rebuilt from each person's history (source 'history', on the agent read), for the
 * days before their counter was read: each priced message by the UTC day of its timestamp, kept for days before their
 * agent's current limit's day (that day is its counter's, read by the watcher) and before today, and for a day closed
 * with no reading ('unread', which it replaces); never over a day read already.
 */
export const SPEND_PASS: HistoryPass = {
  key: SPEND_BACKFILL_KEY,
  name: "builder_spend_backfill",
  count(message) {
    const usd = historyCost(message);
    if (!(usd > 0) || typeof message?.timestamp !== "number" || !Number.isFinite(message.timestamp)) return null;
    return { day: new Date(message.timestamp).toISOString().slice(0, 10), amount: usd };
  },
  async write(db, owner, agent, perDay) {
    if (!perDay.size) return { days: 0, messages: 0, usd: 0 };
    const days = [...perDay.keys()];
    // Before their current limit's day (its counter's), or a day closed with no reading at all; and never today.
    const { rows } = await db.query(`
      insert into builder_spend_daily (owner, day, agent, usd, source, closed)
      select $1, kept.day, $4, kept.usd, 'history', true from unnest($2::date[], $3::numeric[]) as kept (day, usd)
      where kept.day < ${UTC_TODAY} and (kept.day < coalesce((select a.spend_day from builder_agents a where a.owner = $1), ${UTC_TODAY})
        or exists (select 1 from builder_spend_daily s where s.owner = $1 and s.day = kept.day and s.source = 'unread'))
      on conflict (owner, day, agent) do update set usd = excluded.usd, source = 'history', updated_at = now()
      where builder_spend_daily.source = 'unread'
      returning to_char(day, 'YYYY-MM-DD') as day`, [owner, days, days.map(day => micro(perDay.get(day)!.amount)), agent]);
    const kept = rows.map(row => perDay.get(row.day as string)!);
    return { days: kept.length, messages: kept.reduce((sum, day) => sum + day.n, 0), usd: kept.reduce((sum, day) => sum + day.amount, 0) };
  },
};

/**
 * Once ever, by the watcher's lease holder after builder_daily's backfill: camel-builder's spend for the days before it
 * was read as it went, rebuilt from each person's history in camelRun (SPEND_PASS), the way backfillBuilderHistory goes
 * (claimed, a person at a time, resumable after a drain, a failing person tried again and given up on after 5 tries).
 * Limits: an agent made again (forgetAgent) has only its own history; a deleted account's spend went with it.
 */
export function backfillBuilderSpend(db: Db, camelRun: Pick<CamelRun, "history">, options: BackfillOptions = {}): Promise<BackfillResult> {
  return runHistoryPass(db, camelRun, SPEND_PASS, options);
}

// --- The tool: spend per day by what it went to, who and what drove it, and the month against the cap ---

/** The top people and bots: at most this many each. */
export const SPEND_TOP = 25;
/** The recent daily rate the month is projected at: the average of this many full UTC days before today. */
export const RATE_DAYS = 7;

export interface SpendDay {
  day: string;
  /** camelRun's meter: what the day cost in all (null: not read back that far). */
  camelrun_usd: number | null;
  builder_usd: number; previews_usd: number; bots_usd: number; profiler_usd: number;
  /** The team's accounts' camel-builder, previews and bots, when they aren't counted in the rest. */
  team_usd: number;
  /** camelRun's total less all of the above: never below 0 (null: the total isn't known). */
  other_usd: number | null;
  /** What our records counted past camelRun's total (0 almost always). */
  over_usd: number;
}

/**
 * The `spend` tool's answer for the last `days` UTC days, today's so far the last: one row per day split by what it went
 * to (SpendDay), the people and bots that spent most in those days, and `summary`: the month against camelRun's cap
 * with a projection at the recent daily rate, the window's totals by kind, spend per active builder and per bot used,
 * and how far back each figure is known. With `includeTeam`, the team's accounts are counted in camel-builder, previews
 * and bots, and listed; without (the default), their spend is `team_usd` alone and they aren't listed.
 */
export async function spendReport(db: Db, team: string[], days: number, includeTeam = false, now = new Date()) {
  const first = `(${UTC_TODAY} - ($2::int - 1))`;
  const [daily, people, bots, state, used, monthUsage] = await Promise.all([
    db.query(`
      with span as (select d::date as day from generate_series(${first}, ${UTC_TODAY}, interval '1 day') d),
      meter as (select day, sum(cost) as usd from camelrun_usage_daily where day >= ${first} group by day),
      builder as (
        select day, sum(usd) filter (where not ${TEAM_SQL("owner")}) as outside, sum(usd) filter (where ${TEAM_SQL("owner")}) as team
        from builder_spend_daily where day >= ${first} group by day
      ),
      previews as (
        select day, sum(usd) filter (where not ${TEAM_SQL("owner")}) as outside, sum(usd) filter (where ${TEAM_SQL("owner")}) as team
        from builder_preview_spend where day >= ${first} group by day
      ),
      bots as (
        select s.day, sum(s.usd) filter (where not coalesce(${TEAM_SQL("b.owner")}, false)) as outside,
          sum(s.usd) filter (where coalesce(${TEAM_SQL("b.owner")}, false)) as team
        from bot_ai_spend s left join app_bots b using (bot) where s.day >= ${first} group by s.day
      )
      select to_char(s.day, 'YYYY-MM-DD') as day, m.usd as meter, bu.outside as builder, bu.team as builder_team, p.outside as previews, p.team as previews_team,
        bo.outside as bots, bo.team as bots_team, pr.usd as profiler
      from span s left join meter m using (day) left join builder bu using (day) left join previews p using (day) left join bots bo using (day)
        left join profiler_spend_daily pr using (day)
      order by s.day`, [team, days]),
    db.query(`
      with spent as (
        select owner, usd as builder, 0 as previews, 0 as bots from builder_spend_daily where day >= ${first}
        union all select owner, 0, usd, 0 from builder_preview_spend where day >= ${first}
        union all select b.owner, 0, 0, s.usd from bot_ai_spend s join app_bots b using (bot) where s.day >= ${first}
      ),
      people as (select owner, sum(builder) as builder, sum(previews) as previews, sum(bots) as bots from spent group by owner)
      select p.owner, u.name, ${TEAM_SQL("p.owner")} as team, p.builder, p.previews, p.bots, p.builder + p.previews + p.bots as total
      from people p left join users u on u.id = p.owner
      where p.builder + p.previews + p.bots > 0 and ($3 or not ${TEAM_SQL("p.owner")})
      order by total desc, p.owner limit $4`, [team, days, includeTeam, SPEND_TOP]),
    db.query(`
      select s.bot, d.name, b.owner, u.name as owner_name, coalesce(${TEAM_SQL("b.owner")}, false) as team, b.bot is null as deleted,
        sum(s.usd) as usd, count(*) filter (where s.usd > 0)::int as days
      from bot_ai_spend s left join app_bots b using (bot) left join discord_bots d on d.bot = s.bot left join users u on u.id = b.owner
      where s.day >= ${first} and ($3 or not coalesce(${TEAM_SQL("b.owner")}, false))
      group by s.bot, d.name, b.owner, u.name, b.bot
      having sum(s.usd) > 0
      order by usd desc, s.bot limit $4`, [team, days, includeTeam, SPEND_TOP]),
    db.query(`
      select key, value from ops_state where key in ('camelrun_spend', $1, 'spend_capture_from', $2)
      union all select 'rebuilt_from', to_char(min(day), 'YYYY-MM-DD') from builder_spend_daily where source = 'history'`, [USAGE_KEY, SPEND_BACKFILL_KEY]),
    db.query(`
      select
        (select count(distinct owner)::int from builder_daily where day >= ${first} and ($3 or not ${TEAM_SQL("owner")})) as builders,
        (select count(distinct e.bot)::int from bot_events e left join app_bots b using (bot)
          where e.at >= ${first}::timestamp at time zone 'utc' and ${USAGE_SQL("e")} in ('used', 'quiet', 'ai') and ($3 or not coalesce(${TEAM_SQL("b.owner")}, false))) as bots`,
    [team, days, includeTeam]),
    db.query(`
      select to_char(day, 'YYYY-MM-DD') as day, sum(cost) as usd from camelrun_usage_daily
      where day >= least(date_trunc('month', ${UTC_TODAY}::timestamp)::date, ${UTC_TODAY} - $1::int) group by day order by day`, [RATE_DAYS]),
  ]);

  const kept = (key: string) => {
    const row = state.rows.find(entry => entry.key === key);
    if (!row?.value) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  };
  const meter = kept(USAGE_KEY) as { from?: string; at?: string } | null;
  const knownFrom = typeof meter?.from === "string" ? meter.from : null;
  const capture = kept("spend_capture_from");
  const backfill = kept(SPEND_BACKFILL_KEY) as { done?: string } | null;

  const rows: SpendDay[] = daily.rows.map(row => {
    const team = num(row.builder_team) + num(row.previews_team) + num(row.bots_team);
    const parts = {
      builder_usd: num(row.builder) + (includeTeam ? num(row.builder_team) : 0),
      previews_usd: num(row.previews) + (includeTeam ? num(row.previews_team) : 0),
      bots_usd: num(row.bots) + (includeTeam ? num(row.bots_team) : 0),
      profiler_usd: num(row.profiler),
      team_usd: includeTeam ? 0 : team,
    };
    const attributed = parts.builder_usd + parts.previews_usd + parts.bots_usd + parts.profiler_usd + parts.team_usd;
    // A day before the meter was first read back to is unknown; after it, a day with no rows cost nothing.
    const total = row.meter !== null ? num(row.meter) : knownFrom && row.day >= knownFrom ? 0 : null;
    return {
      day: row.day as string, camelrun_usd: total === null ? null : round(total),
      builder_usd: round(parts.builder_usd), previews_usd: round(parts.previews_usd), bots_usd: round(parts.bots_usd), profiler_usd: round(parts.profiler_usd),
      team_usd: round(parts.team_usd),
      other_usd: total === null ? null : round(Math.max(0, total - attributed)),
      over_usd: total === null ? 0 : round(Math.max(0, attributed - total)),
    };
  });

  const sum = (pick: (row: SpendDay) => number | null) => round(rows.reduce((total, row) => total + (pick(row) ?? 0), 0));
  const window = {
    days, camelrun_usd: sum(row => row.camelrun_usd), camelrun_days: rows.filter(row => row.camelrun_usd !== null).length,
    builder_usd: sum(row => row.builder_usd), previews_usd: sum(row => row.previews_usd), bots_usd: sum(row => row.bots_usd),
    profiler_usd: sum(row => row.profiler_usd), team_usd: sum(row => row.team_usd), other_usd: sum(row => row.other_usd), over_usd: sum(row => row.over_usd),
  };

  // The month: camelRun's meter (the watcher's reading, else the days kept), against its cap; projected at the recent rate.
  const month = now.toISOString().slice(0, 7);
  const today = now.toISOString().slice(0, 10);
  const reading = kept("camelrun_spend") as { month?: string; spentUsd?: number; capUsd?: number; at?: string } | null;
  const meterDays = new Map(monthUsage.rows.map(row => [row.day as string, num(row.usd)]));
  const monthDays = [...meterDays].filter(([day]) => day.startsWith(month));
  const spent = reading?.month === month ? num(reading.spentUsd) : knownFrom ? monthDays.reduce((total, [, usd]) => total + usd, 0) : null;
  const cap = reading && num(reading.capUsd) > 0 ? num(reading.capUsd) : null;
  // The last RATE_DAYS full days before today that the meter knows (fewer at the start of its record).
  const recent = Array.from({ length: RATE_DAYS }, (_, back) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1 - back)).toISOString().slice(0, 10))
    .filter(day => knownFrom && day >= knownFrom);
  const monthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const monthEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);
  const elapsedDays = Math.max((now.getTime() - monthStart) / 86_400_000, 1 / 24);
  // With no full day known yet, the month's pace so far.
  const rate = recent.length ? recent.reduce((total, day) => total + (meterDays.get(day) ?? 0), 0) / recent.length : spent !== null ? spent / elapsedDays : null;
  const daysLeft = (monthEnd - now.getTime()) / 86_400_000;
  const projected = spent !== null && rate !== null ? spent + rate * daysLeft : null;

  const builders = used.rows[0].builders as number, botsUsed = used.rows[0].bots as number;
  return {
    rows,
    people: people.rows.map(row => ({
      id: row.owner as string, name: (row.name as string | null) ?? null, team: Boolean(row.team),
      builder_usd: round(num(row.builder)), previews_usd: round(num(row.previews)), bots_usd: round(num(row.bots)), total_usd: round(num(row.total)),
    })),
    bots: bots.rows.map(row => ({
      id: row.bot as string, name: (row.name as string | null) ?? null, owner: (row.owner_name as string | null) ?? null, owner_id: (row.owner as string | null) ?? null,
      team: Boolean(row.team), deleted: Boolean(row.deleted), usd: round(num(row.usd)), days: row.days as number,
    })),
    summary: {
      month, today, team_included: includeTeam,
      month_spent_usd: spent === null ? null : round(spent), cap_usd: cap, cap_share: spent !== null && cap ? Math.round((spent / cap) * 1e4) / 1e4 : null,
      daily_rate_usd: rate === null ? null : round(rate), rate_days: recent.length, days_left: Math.round(daysLeft * 100) / 100,
      projected_month_usd: projected === null ? null : round(projected),
      window,
      active_builders: builders, per_active_builder_usd: builders ? round((window.builder_usd + window.previews_usd) / builders) : null,
      bots_used: botsUsed, per_bot_used_usd: botsUsed ? round(window.bots_usd / botsUsed) : null,
      camelrun_known_from: knownFrom, builder_read_from: typeof capture === "string" ? capture : null,
      builder_rebuilt_from: (kept("rebuilt_from") as string | null) ?? null, builder_rebuilt: backfill?.done ? "done" : backfill ? "running" : "not_started",
    },
  };
}
