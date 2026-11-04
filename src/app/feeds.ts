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
/** Admission (the per-bot, per-owner and platform caps) is serialized platform-wide; it is a few short queries. */
const ADMIT_LOCK = 782130138;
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
  host(bot: string, preview = false): FeedHost {
    const unavailable = async () => { throw new HostError("Feed subscriptions are not changed in preview; declare manifest.feeds and preview kind: feed, or test watch/unwatch live"); };
    return {
      watch: preview ? unavailable : (url, name) => this.watch(bot, url, name),
      unwatch: preview ? unavailable : url => this.unwatch(bot, url),
      list: () => this.list(bot),
      read: url => this.read(bot, url, preview),
    };
  }

  private async owner(sql: Sql, bot: string): Promise<string> {
    const { rows } = await sql.query("select coalesce(t.billing_subject,b.owner) as owner from app_bots b left join teams t on t.id=b.team_id where b.bot = $1", [bot]);
    if (!rows.length) throw new HostError("Feed access needs a bot owner");
    return rows[0].owner;
  }

  /** The URL's row, made (within the platform cap) when new, and marked used. Orphans unused for a day go first. */
  private async admit(sql: Sql, url: string) {
    await sql.query("select pg_advisory_xact_lock($1)", [ADMIT_LOCK]);
    await this.prune(sql);
    const { rowCount } = await sql.query("update feeds set touched_at = now() where url = $1", [url]);
    if (rowCount) return;
    const { rows } = await sql.query("select count(*)::int n from feeds");
    if (rows[0].n >= FEED_LIMITS.distinct) {
      limitHit("feeds_platform", null, null, FEED_LIMITS.distinct);
      throw new HostError("The platform feed limit is full; try again later");
    }
    await sql.query("insert into feeds(url) values ($1)", [url]);
  }

  private async prune(sql: Sql) {
    await sql.query("delete from feeds f where touched_at < now() - interval '1 day' and not exists (select 1 from bot_feeds b where b.url = f.url)");
    await sql.query("delete from feed_reads where window_at < now() - interval '1 day'");
  }

  private async add(sql: Sql, bot: string, input: string, name: string | undefined, source: "manifest" | "dynamic") {
    const url = feedUrl(input);
    if (name !== undefined && (!name.trim() || name.length > 64)) throw new HostError("A feed name is 1-64 characters");
    await this.admit(sql, url);
    const owner = await this.owner(sql, bot);
    const counts = await sql.query(`select (select count(*) from bot_feeds where bot = $1 and url <> $2)::int bot,
      (select count(*) from bot_feeds f join app_bots b using (bot) left join teams t on t.id=b.team_id where coalesce(t.billing_subject,b.owner) = $3 and not (f.bot = $1 and f.url = $2))::int owner`, [bot, url, owner]);
    if (counts.rows[0].bot >= FEED_LIMITS.perBot || counts.rows[0].owner >= FEED_LIMITS.perOwner) {
      limitHit("feeds", bot, owner, counts.rows[0].bot >= FEED_LIMITS.perBot ? FEED_LIMITS.perBot : FEED_LIMITS.perOwner);
      throw new HostError(`Feed limit: ${FEED_LIMITS.perBot} per bot and ${FEED_LIMITS.perOwner} per owner`);
    }
    // watch does not turn a manifest entry dynamic (unwatch would then remove what the manifest declares).
    await sql.query(`insert into bot_feeds(bot, url, name, source) values ($1, $2, $3, $4) on conflict (bot, url)
      do update set name = excluded.name, source = excluded.source where bot_feeds.source <> 'manifest' or excluded.source = 'manifest'`, [bot, url, name ?? null, source]);
    // Seeded on the next poll, at once; not a failing one's (watching again must not hammer it), nor a lease under way.
    await sql.query("update feeds set next_at = least(next_at, now()) where url = $1 and failures = 0 and exists (select 1 from bot_feeds where url = $1 and not seeded)", [url]);
  }

  watch(bot: string, url: string, name?: string): Promise<void> {
    return transaction(this.db, sql => this.add(sql, bot, url, name, "dynamic"));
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
    for (const feed of manifest.feeds ?? []) await this.add(sql, bot, feed.url, feed.name, "manifest");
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
      const current = (await sql.query<{ items: FeedItem[]; seen: Record<string, number> }>("select items, seen from feeds where url = $1 for update", [row.url])).rows[0];
      if (!current) return fetched.status === 200 ? fetched.items : row.items;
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
