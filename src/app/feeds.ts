import type pg from "pg";
import { createHash } from "node:crypto";
import { transaction } from "../db.ts";
import { HostError } from "../discord/index.ts";
import type { BotManifest, FeedEvent, FeedItem, FeedSubscription, Feeds as FeedHost } from "../types.ts";
import { Outbound } from "./outbound.ts";
import { FEED_LIMITS, feedUrl, parseFeed } from "./feed-parser.ts";
import { limitHit } from "../ops/limit-hits.ts";

type Sql = pg.Pool | pg.PoolClient;
type Row = { url: string; items: FeedItem[]; etag: string | null; modified: string | null; fetched_at: Date | null; failures: number; next_at: Date };
type Fetched = { status: 200; items: FeedItem[]; etag: string | null; modified: string | null } | { status: 304 };
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
/** Admission is serialized across bots. At the platform cap, unwatched URLs give way to new ones. */
export const lockFeedAdmission = (sql: Sql) => sql.query("select pg_advisory_xact_lock($1)", [782130138]);
/** Three failed polls in a row back off 16–20 minutes. The next failure backs off 32–40 minutes. */
const BACKED_OFF_FAILURES = 3;
/** A claimed URL is not due again for this long: one node fetches it (10 s a hop, 3 redirects at most). */
const LEASE_MS = 120_000;
const backoffMs = (failures: number) => Math.min(6 * 3600_000, 300_000 * 2 ** Math.min(failures, 7)) * (0.8 + Math.random() * 0.2);

/**
 * Shared RSS/Atom polling (docs/guides.md, Feeds). Each URL is polled once for every bot watching it: a node claims a
 * due URL by moving its `next_at` past the fetch (a lease), fetches outside any transaction, then commits the result
 * under the row's lock: the items no poll saw before go into `event_inbox` (one row per bot and item, keyed by both,
 * which the inbox's sweep runs) together with the seen IDs, so a crash loses no item and a race sends none twice.
 */
export class Feeds {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private started = false;
  private stopping = false;
  private db: pg.Pool;
  private outbound: Outbound;
  constructor(db: pg.Pool, outbound = new Outbound({ maxResponseBytes: FEED_LIMITS.bytes, maxFileBytes: FEED_LIMITS.bytes, perMinute: 1000, perMinuteBytes: 1024 * 1024 * 1024 })) {
    this.db = db;
    this.outbound = outbound;
  }

  /** ctx.feeds for `bot`. A preview reads, but neither changes subscriptions nor advances what live polls saw. */
  host(bot: string, preview = false, forOthers?: () => Promise<boolean>): FeedHost {
    const unavailable = async () => { throw new HostError("Feed subscriptions are not changed in preview; declare manifest.feeds and preview kind: feed, or test watch/unwatch live"); };
    return {
      watch: preview ? unavailable : (url, name) => this.watch(bot, url, name, forOthers),
      unwatch: preview ? unavailable : url => this.unwatch(bot, url),
      list: () => this.list(bot),
      read: url => this.read(bot, url, preview),
    };
  }

  private async owner(sql: Sql, bot: string): Promise<string> {
    const { rows } = await sql.query("select owner from app_bots where bot = $1", [bot]);
    if (!rows.length) throw new HostError("Feed access needs a bot owner");
    return rows[0].owner;
  }

  /** Mark the URL used, or make its row. Backed-off watches count again on recovery. At or above the cap,
   * the least recently touched unwatched URL gives way. */
  private async admit(sql: Sql, url: string) {
    await lockFeedAdmission(sql);
    await this.prune(sql);
    const { rowCount } = await sql.query("update feeds set touched_at = now() where url = $1", [url]);
    if (rowCount) return;
    const { rows } = await sql.query(`select count(*) filter (where f.failures < $1
      or not exists (select 1 from bot_feeds b where b.url = f.url))::int n from feeds f`, [BACKED_OFF_FAILURES]);
    if (rows[0].n >= FEED_LIMITS.distinct) {
      const evicted = await sql.query(`delete from feeds where url = (
        select f.url from feeds f where not exists (select 1 from bot_feeds b where b.url = f.url)
        order by f.touched_at limit 1 for update skip locked)`);
      if (!evicted.rowCount) {
        limitHit("feeds_platform", null, null, FEED_LIMITS.distinct);
        throw new HostError("The platform feed limit is full; try again later");
      }
    }
    await sql.query("insert into feeds(url) values ($1)", [url]);
  }

  private async prune(sql: Sql) {
    await sql.query("delete from feeds f where touched_at < now() - interval '1 day' and not exists (select 1 from bot_feeds b where b.url = f.url)");
    await sql.query("delete from feed_reads where window_at < now() - interval '1 day'");
  }

  private async add(sql: Sql, bot: string, input: string, name: string | undefined, source: "manifest" | "dynamic", others: boolean) {
    const url = feedUrl(input);
    if (name !== undefined && (!name.trim() || name.length > 64)) throw new HostError("A feed name is 1-64 characters");
    await this.admit(sql, url);
    const owner = await this.owner(sql, bot);
    const { rows: [counts] } = await sql.query(`select exists (select 1 from bot_feeds where bot = $1 and url = $2) as watched,
      count(*) filter (where f.bot = $1)::int as bot, count(*)::int as owner,
      count(*) filter (where f.others and f.bot = $1)::int as bot_others, count(*) filter (where f.others)::int as owner_others
      from bot_feeds f join app_bots b using (bot) where b.owner = $3 and not (f.bot = $1 and f.url = $2)`, [bot, url, owner]);
    if (counts.bot >= FEED_LIMITS.perBot || counts.owner >= FEED_LIMITS.perOwner) {
      limitHit("feeds", bot, owner, counts.bot >= FEED_LIMITS.perBot ? FEED_LIMITS.perBot : FEED_LIMITS.perOwner);
      throw new HostError(`Feed limit: ${FEED_LIMITS.perBot} per bot and ${FEED_LIMITS.perOwner} per owner`);
    }
    if (others && !counts.watched) {
      const { othersPerBot, othersPerOwner, perBot, perOwner } = FEED_LIMITS;
      if (counts.bot_others >= othersPerBot) {
        limitHit("feeds_others_bot", bot, owner, othersPerBot);
        // The streams template matches /Feed limit/i.
        throw new HostError(`Feed limit reached for other people (their servers and DMs). They share ${othersPerBot} feeds at most on one bot, half of its ${perBot}, so the owner's own servers always have room. Unwatch some of theirs first.`);
      }
      if (counts.owner_others >= othersPerOwner) {
        limitHit("feeds_others", bot, owner, othersPerOwner);
        // The streams template matches /Feed limit/i.
        throw new HostError(`Feed limit reached for other people (their servers and DMs). They share ${othersPerOwner} feeds at most across all the owner's bots, half of the owner's ${perOwner}, so the owner's own servers always have room. Unwatch some of theirs first.`);
      }
    }
    // watch does not turn a manifest entry dynamic (unwatch would then remove what the manifest declares).
    await sql.query(`insert into bot_feeds(bot, url, name, source, others) values ($1, $2, $3, $4, $5) on conflict (bot, url)
      do update set name = excluded.name, source = excluded.source, others = bot_feeds.others and excluded.others
      where bot_feeds.source <> 'manifest' or excluded.source = 'manifest'`, [bot, url, name ?? null, source, others]);
    // Seeded on the next poll, at once; not a failing one's (watching again must not hammer it), nor a lease under way.
    await sql.query("update feeds set next_at = least(next_at, now()) where url = $1 and failures = 0 and exists (select 1 from bot_feeds where url = $1 and not seeded)", [url]);
  }

  async watch(bot: string, url: string, name?: string, forOthers: () => Promise<boolean> = async () => false): Promise<void> {
    const others = await forOthers();
    return transaction(this.db, sql => this.add(sql, bot, url, name, "dynamic", others));
  }

  async unwatch(bot: string, input: string): Promise<void> {
    const url = feedUrl(input);
    await transaction(this.db, async sql => {
      const found = await sql.query("select source from bot_feeds where bot = $1 and url = $2", [bot, url]);
      if (found.rows[0]?.source === "manifest") throw new HostError("Remove this feed from the manifest");
      await sql.query("delete from bot_feeds where bot = $1 and url = $2", [bot, url]);
      await sql.query("update feeds set touched_at = now() where url = $1", [url]);
    });
  }

  async list(bot: string): Promise<FeedSubscription[]> {
    const { rows } = await this.db.query("select url, name from bot_feeds where bot = $1 order by url", [bot]);
    return rows.map(row => ({ url: row.url, ...(row.name ? { name: row.name } : {}) }));
  }

  /** On release, in its transaction: the manifest's feeds become the bot's manifest subscriptions. */
  async sync(bot: string, manifest: BotManifest, sql: Sql): Promise<void> {
    const urls = (manifest.feeds ?? []).map(feed => feedUrl(feed.url));
    await sql.query("delete from bot_feeds where bot = $1 and source = 'manifest' and not (url = any($2::text[]))", [bot, urls]);
    for (const feed of manifest.feeds ?? []) await this.add(sql, bot, feed.url, feed.name, "manifest", false);
  }

  /** ctx.feeds.read: the cached items when under 5 minutes old, else fetched now (a live read is a poll too). */
  async read(bot: string, input: string, preview = false): Promise<FeedItem[]> {
    const url = feedUrl(input);
    const row = await transaction(this.db, async sql => {
      const owner = await this.owner(sql, bot);
      const quota = await sql.query(`insert into feed_reads(owner) values ($1) on conflict (owner) do update set
        reads = case when feed_reads.window_at < now() - interval '1 minute' then 1 else feed_reads.reads + 1 end,
        window_at = case when feed_reads.window_at < now() - interval '1 minute' then now() else feed_reads.window_at end
        where feed_reads.reads < $2 or feed_reads.window_at < now() - interval '1 minute' returning owner`, [owner, FEED_LIMITS.readsPerMinute]);
      if (!quota.rowCount) {
        limitHit("feed_reads", bot, owner, FEED_LIMITS.readsPerMinute);
        throw new HostError(`Feed reads are limited to ${FEED_LIMITS.readsPerMinute} per owner per minute`);
      }
      await this.admit(sql, url);
      return (await sql.query<Row>("select * from feeds where url = $1", [url])).rows[0]!;
    });
    if (row.fetched_at && Date.now() - row.fetched_at.getTime() < FEED_LIMITS.cacheMs) return row.items;
    // A failing origin is not hammered by reads between its retries.
    if (row.failures > 0 && row.next_at.getTime() > Date.now()) throw new HostError("The feed's last fetch failed; it is retried later");
    if (preview) {
      const fetched = await this.fetch(row);
      return fetched.status === 200 ? fetched.items : row.items;
    }
    return this.poll(row);
  }

  /** Fetch with the cached validators, following up to 3 redirects, each checked as the first (HTTPS, public addresses). */
  private async fetch(row: Row): Promise<Fetched> {
    const headers: Record<string, string> = { accept: "application/atom+xml, application/rss+xml, application/xml, text/xml", "user-agent": "camelBots feed reader" };
    if (row.fetched_at && row.etag) headers["if-none-match"] = row.etag;
    if (row.fetched_at && row.modified) headers["if-modified-since"] = row.modified;
    let url = row.url;
    for (let hop = 0; ; hop++) {
      const response = await this.outbound.fetchBytes("feeds", url, { headers, maxBytes: FEED_LIMITS.bytes });
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(response.status) && location && hop < 3) {
        url = feedUrl(new URL(location, url).href);
        continue;
      }
      if (response.status === 304 && row.fetched_at) return { status: 304 };
      if (response.status !== 200) throw new FeedFetchError(response.status, `The feed answered HTTP ${response.status}${response.status === 403 ? " (the site blocks the platform)" : ""}`);
      return {
        status: 200, items: parseFeed(response.body.toString("utf8"), url),
        etag: response.headers.etag?.slice(0, 2048) ?? null, modified: response.headers["last-modified"]?.slice(0, 256) ?? null,
      };
    }
  }

  /** Fetch `row` and commit what came: its items, or a HostError for a failure (counted, and backed off). */
  private async poll(row: Row): Promise<FeedItem[]> {
    let fetched: Fetched;
    try {
      fetched = await this.fetch(row);
    } catch (error) {
      const status = error instanceof FeedFetchError ? error.status : null;
      await this.db.query(`update feeds set failures = least(failures + 1, 20), polls = polls + 1, failed_polls = failed_polls + 1, last_status = $2,
        next_at = now() + $3 * interval '1 millisecond' where url = $1`, [row.url, status, backoffMs(row.failures)]);
      // A hash, never the URL (a query string may carry an identifier) or the origin's text.
      console.log(JSON.stringify({ type: "feed_poll_failed", feed: hash(row.url).slice(0, 16), status, failures: row.failures + 1 }));
      throw error instanceof HostError ? error : new HostError("The feed could not be read");
    }
    return transaction(this.db, async sql => {
      const current = (await sql.query<{ items: FeedItem[]; seen: Record<string, number>; fetched_at: Date | null }>("select items, seen, fetched_at from feeds where url = $1 for update", [row.url])).rows[0];
      // Gone, or given way and made again (admit) while this fetch ran: a 304 to the old row's validators says nothing
      // about the new one, which has no items to keep, so it seeds nobody (its first 200 does).
      if (!current || (fetched.status === 304 && !current.fetched_at)) return fetched.status === 200 ? fetched.items : row.items;
      const next = 300_000 + Math.random() * 600_000;
      if (fetched.status === 304) {
        await sql.query("update bot_feeds set seeded = true where url = $1 and not seeded", [row.url]);
        await sql.query(`update feeds set fetched_at = now(), failures = 0, polls = polls + 1, last_status = 304,
          next_at = now() + $2 * interval '1 millisecond' where url = $1`, [row.url, next]);
        return current.items;
      }
      const now = Date.now(), seen = current.seen;
      // Newest first; a feed that renumbers everything at once sends its newest few, not a flood.
      const fresh = fetched.items.filter(item => seen[hash(item.id)] === undefined).slice(0, FEED_LIMITS.eventsPerPoll).reverse();
      if (fresh.length) {
        const subscribers = await sql.query(`select f.bot, f.name from bot_feeds f join app_bots b using (bot) join discord_bots d using (bot)
          left join discord_apps a on a.application_id = d.app
          where f.url = $1 and f.seeded and not b.paused and coalesce(a.status, 'ready') = 'ready'`, [row.url]);
        for (const sub of subscribers.rows) {
          for (const [i, item] of fresh.entries()) {
            const event: FeedEvent = { kind: "feed", bot: sub.bot, at: now, guild: null, channel: null, user: null, feed: { url: row.url, ...(sub.name ? { name: sub.name } : {}) }, item };
            // Due a millisecond apart, so the inbox's sweep runs them oldest first.
            await sql.query("insert into event_inbox(key, events, due_at) values ($1, $2, now() + $3 * interval '1 millisecond') on conflict do nothing",
              [`feed:${sub.bot}:${hash(`${row.url}\n${item.id}`).slice(0, 32)}`, JSON.stringify([event]), i]);
          }
        }
      }
      for (const item of fetched.items) seen[hash(item.id)] = now;
      const kept = Object.fromEntries(Object.entries(seen).filter(([, at]) => at > now - FEED_LIMITS.seenMs).sort((a, b) => b[1] - a[1]).slice(0, FEED_LIMITS.seen));
      await sql.query("update bot_feeds set seeded = true where url = $1 and not seeded", [row.url]);
      await sql.query(`update feeds set items = $2, seen = $3, etag = $4, modified = $5, fetched_at = now(), failures = 0, polls = polls + 1, last_status = 200,
        next_at = now() + $6 * interval '1 millisecond' where url = $1`, [row.url, JSON.stringify(fetched.items), JSON.stringify(kept), fetched.etag, fetched.modified, next]);
      return fetched.items;
    });
  }

  /** Poll the due URLs bots watch, four at a time, until none are due (or 300 this tick); then prune. */
  async tick(): Promise<void> {
    let remaining = 300;
    const worker = async () => {
      while (remaining-- > 0 && !this.stopping) {
        const { rows } = await this.db.query<Row>(`update feeds set next_at = now() + $1 * interval '1 millisecond' where url = (
          select f.url from feeds f where f.next_at <= now() and exists (select 1 from bot_feeds b where b.url = f.url)
          order by f.next_at limit 1 for update skip locked) returning *`, [LEASE_MS]);
        if (!rows.length) return;
        // A fetch failure is counted and logged by poll; anything else (the database) leaves the lease to run out and retry.
        await this.poll(rows[0]!).catch(error => {
          if (!(error instanceof HostError)) console.error(JSON.stringify({ type: "feed_poll_commit_failed", error: (error as Error).message }));
        });
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    await this.prune(this.db);
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    const run = () => {
      this.running = this.tick().catch(error => console.error(JSON.stringify({ type: "feed_tick_failed", error: (error as Error).message }))).finally(() => {
        this.running = undefined;
        if (!this.stopping) { this.timer = setTimeout(run, 30_000); this.timer.unref(); }
      });
    };
    run();
  }

  async stop() {
    this.stopping = true;
    this.started = false;
    clearTimeout(this.timer);
    await this.running;
  }
}

/** An origin's answer we don't take (blocked, gone, a redirect too many), with its status for `last_status`. */
class FeedFetchError extends HostError {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
