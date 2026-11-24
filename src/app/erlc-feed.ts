import type { Db } from "../db.ts";
import type { BotEvent, ErlcEvent } from "../types.ts";
import { ERLC_ENTRY_TYPES, entryKey, newEntries, serverIdOf, type Erlc, type ErlcCursor, type ErlcEntryType } from "./erlc.ts";

/**
 * ER:LC's logs as events (the manifest's `erlc` and an `erlc` handler; docs/guides.md "ER:LC"): instead of every bot
 * polling PRC and telling new entries from old by hand, camel reads each private server's logs once every POLL_MS for
 * all the bots that hear it, and delivers what is new to each, through the inbox (so once each).
 *
 * - **Who hears what** (erlc_feeds, migrations/143): a released bot whose manifest has `erlc`, with an `erlc` handler,
 *   not paused, in at least one server (PRC's rule: a bot removed from its servers stops using their keys). `sync`
 *   keeps the rows in step, opening a bot's key (its secret) only when its row has no server yet or its secret changed:
 *   the server is the key's part after the dash, which never changes, so bots with keys for one server share it.
 * - **Polling** (erlc_servers): any node claims due servers (`for update skip locked`, a claim lasts CLAIM_MS), reads
 *   the server once with a key one of its bots holds (kept in memory KEY_MS, then opened again), and moves its cursor
 *   (erlc.ts `newEntries`: a server's first read delivers nothing). A failed read backs off, up to MAX_BACKOFF_MS; a
 *   refused key is opened again at the next read.
 * - Only with camel's PRC application key (ERLC_API_KEY): PRC refuses one address polling many servers without it.
 */

export const ERLC_OFF_RELEASE = "This bot has an `erlc` handler, and camel's ER:LC log feed isn't on yet: remove the handler (ctx.roblox.erlc() reads still work) to release";

export const ERLC_FEED = {
  pollMs: 10_000,
  /** Entries in one event at most; more come as more events. */
  entriesPerEvent: 50,
  claimMs: 30_000,
  keyMs: 10 * 60_000,
  maxBackoffMs: 10 * 60_000,
  /** Servers one node reads per tick at most. */
  perTick: 10,
  tickMs: 2_000,
  syncMs: 60_000,
} as const;

export interface ErlcFeedOptions {
  db: Db;
  erlc: Erlc;
  /** A bot's secret's value (BotSecrets), or undefined when it has none by that name. */
  secret(bot: string, name: string): Promise<string | undefined>;
  /** Into the inbox, keyed so a retry delivers once. */
  deliver(key: string, events: BotEvent[]): Promise<unknown>;
  now?: () => number;
}

type Feed = { bot: string; secret: string; events: ErlcEntryType[] };

export class ErlcFeed {
  readonly #options: ErlcFeedOptions;
  readonly #now: () => number;
  /** bot → its key, opened at most KEY_MS ago, and the secret's name it came from. */
  readonly #keys = new Map<string, { key: string; name: string; until: number }>();

  constructor(options: ErlcFeedOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async #key(bot: string, name: string, fresh = false): Promise<string | undefined> {
    const kept = this.#keys.get(bot);
    if (!fresh && kept && kept.name === name && kept.until > this.#now()) return kept.key;
    const key = await this.#options.secret(bot, name);
    if (key) this.#keys.set(bot, { key, name, until: this.#now() + ERLC_FEED.keyMs });
    else this.#keys.delete(bot);
    return key;
  }

  #timers: NodeJS.Timeout[] = [];

  /** Every node keeps the feeds in step and reads the servers that are due. */
  start(): void {
    const safely = (what: string, run: () => Promise<unknown>) => () => void run().catch(error => console.error(JSON.stringify({ type: `erlc_${what}_failed`, error: (error as Error).message })));
    this.#timers.push(setInterval(safely("sync", () => this.sync()), ERLC_FEED.syncMs), setInterval(safely("tick", () => this.tick()), ERLC_FEED.tickMs));
    safely("sync", () => this.sync())();
  }

  stop(): void {
    for (const timer of this.#timers) clearInterval(timer);
    this.#timers = [];
  }

  /** Feeds in step with the released bots that hear ER:LC: added, changed, and gone with their bot's manifest. */
  async sync(): Promise<{ feeds: number; added: number; removed: number }> {
    const { db } = this.#options;
    const { rows } = await db.query<{ bot: string; erlc: { secret?: string; events?: string[] } }>(`
      select b.bot, b.manifest->'erlc' as erlc from discord_bots b
        join app_bots a on a.bot = b.bot and not a.paused
        join bot_releases r on r.bot = b.bot join bot_versions v on v.bot = r.bot and v.version = r.version
      where jsonb_typeof(b.manifest->'erlc') = 'object' and 'erlc' = any(coalesce(v.handlers, '{}'))
        and exists (select 1 from discord_bindings d where d.bot = b.bot)`);
    const wanted = new Map<string, Feed>(rows.map(row => [row.bot, {
      bot: row.bot, secret: typeof row.erlc.secret === "string" ? row.erlc.secret : "ERLC_SERVER_KEY",
      events: (Array.isArray(row.erlc.events) ? row.erlc.events : ERLC_ENTRY_TYPES).filter((type): type is ErlcEntryType => (ERLC_ENTRY_TYPES as readonly string[]).includes(type)),
    }]));
    const { rows: had } = await db.query<{ bot: string; secret: string; events: string[]; server: string | null }>("select bot, secret, events, server from erlc_feeds");
    let added = 0, removed = 0;
    for (const row of had) {
      if (wanted.has(row.bot)) continue;
      await db.query("delete from erlc_feeds where bot = $1", [row.bot]);
      this.#keys.delete(row.bot);
      removed++;
    }
    const known = new Map(had.map(row => [row.bot, row]));
    for (const feed of wanted.values()) {
      const row = known.get(feed.bot);
      if (row && row.server && row.secret === feed.secret) {
        if (row.events.join() !== feed.events.join()) await db.query("update erlc_feeds set events = $2, updated_at = now() where bot = $1", [feed.bot, feed.events]);
        continue;
      }
      // Its server, from its key: opened now, once.
      const key = await this.#key(feed.bot, feed.secret, true).catch(() => undefined);
      const server = key ? serverIdOf(key) : null;
      await db.query(`
        insert into erlc_feeds (bot, secret, events, server) values ($1, $2, $3, $4)
        on conflict (bot) do update set secret = excluded.secret, events = excluded.events, server = excluded.server, updated_at = now()`, [feed.bot, feed.secret, feed.events, server]);
      if (server) await db.query("insert into erlc_servers (server) values ($1) on conflict do nothing", [server]);
      if (!row) added++;
    }
    await db.query("delete from erlc_servers s where not exists (select 1 from erlc_feeds f where f.server = s.server)");
    return { feeds: wanted.size, added, removed };
  }

  /** Read the servers that are due (claimed here), and deliver what is new. */
  async tick(): Promise<number> {
    const { db } = this.#options;
    const { rows } = await db.query<{ server: string; cursor: ErlcCursor | null; failures: number }>(`
      update erlc_servers set claimed_until = now() + make_interval(secs => $2) where server in (
        select server from erlc_servers where next_at <= now() and (claimed_until is null or claimed_until < now())
        order by next_at limit $1 for update skip locked)
      returning server, cursor, failures`, [ERLC_FEED.perTick, ERLC_FEED.claimMs / 1000]);
    await Promise.all(rows.map(row => this.#poll(row.server, row.cursor, row.failures)));
    return rows.length;
  }

  async #poll(server: string, cursor: ErlcCursor | null, failures: number): Promise<void> {
    const { db } = this.#options;
    const { rows: feeds } = await db.query<Feed>("select bot, secret, events from erlc_feeds where server = $1 order by bot", [server]);
    try {
      let snapshot = null;
      let triedKey = false;
      let lastError: unknown = new Error("no bot hearing this server has its key");
      // A key one of its bots holds: the first that works.
      for (const feed of feeds) {
        let key = await this.#key(feed.bot, feed.secret);
        if (!key || serverIdOf(key) !== server) {
          key = await this.#key(feed.bot, feed.secret, true).catch(() => undefined);
        }
        if (!key || serverIdOf(key) !== server) continue;
        triedKey = true;
        try { snapshot = await this.#options.erlc.snapshot(key, feed.secret); break; }
        catch (error) { lastError = error; this.#keys.delete(feed.bot); }
      }
      if (!snapshot && !triedKey) {
        // Every bot pointing at this server has removed or rotated its secret: detach them so polling stops looping forever.
        for (const feed of feeds) {
          const freshKey = await this.#key(feed.bot, feed.secret, true).catch(() => undefined);
          const nextServer = freshKey ? serverIdOf(freshKey) : null;
          await db.query("update erlc_feeds set server = $2, updated_at = now() where bot = $1 and server = $3", [feed.bot, nextServer, server]);
          if (nextServer && nextServer !== server) {
            await db.query("insert into erlc_servers (server) values ($1) on conflict do nothing", [nextServer]);
          }
        }
        await db.query("delete from erlc_servers where server = $1 and not exists (select 1 from erlc_feeds where server = $1)", [server]);
        console.log(JSON.stringify({ type: "erlc_feed_detached", server, feeds: feeds.length, reason: "no bot hearing this server has its key" }));
        return;
      }
      if (!snapshot) throw lastError;
      const found = newEntries(snapshot.logs, cursor);
      for (const feed of feeds) {
        const mine = found.entries.filter(entry => feed.events.includes(entry.type));
        for (let at = 0; at < mine.length; at += ERLC_FEED.entriesPerEvent) {
          const entries = mine.slice(at, at + ERLC_FEED.entriesPerEvent);
          const event: ErlcEvent = { kind: "erlc", bot: feed.bot, guild: null, channel: null, user: null, at: this.#now(), server: { id: server, name: snapshot.server.name }, entries };
          await this.#options.deliver(`erlc:${feed.bot}:${server}:${entries[0]!.at}:${entryKey(entries[0]!)}`, [event]);
        }
      }
      await db.query(`update erlc_servers set cursor = $2, name = $3, failures = 0, last_error = null, claimed_until = null,
        next_at = now() + make_interval(secs => $4) where server = $1`, [server, found.cursor, snapshot.server.name, ERLC_FEED.pollMs / 1000]);
    } catch (error) {
      const backoff = Math.min(ERLC_FEED.pollMs * 2 ** Math.min(failures + 1, 10), ERLC_FEED.maxBackoffMs);
      const message = (error as Error).message.slice(0, 300);
      console.log(JSON.stringify({ type: "erlc_feed_failed", server, failures: failures + 1, error: message }));
      await db.query(`update erlc_servers set failures = failures + 1, last_error = $2, claimed_until = null,
        next_at = now() + make_interval(secs => $3) where server = $1`, [server, message, backoff / 1000]);
    }
  }
}
