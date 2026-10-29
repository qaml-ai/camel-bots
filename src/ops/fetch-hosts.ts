import { getDomain } from "tldts";
import type { Db } from "../db.ts";
import { TEAM_SQL } from "./queries.ts";

/** Never retain a URL. Private suffixes keep separately operated hosted services separate. */
export function fetchDomain(input: string): string | null {
  try {
    const host = new URL(input).hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
    return getDomain(host, { allowPrivateDomains: true }) ?? (host || null);
  } catch { return null; }
}

const COUNTERS = ["calls", "ok", "auth", "rate_limited", "server_error", "network_error", "html_for_json"] as const;
type Counts = Record<typeof COUNTERS[number], number>;
type Bucket = Counts & { day: string; bot_id: string; domain: string; first_seen: string };
type Outcome = { status?: number; contentType?: string; accept?: string };

/** Distinct day, bot and domain rows a node holds between flushes; calls to new ones past it go uncounted (`dropped`). */
export const FETCH_HOSTS_MAX_KEYS = 10_000;

/** Node-local deltas. Swap before awaiting SQL so requests arriving during a flush belong to the next one. */
export class FetchHosts {
  private pending = new Map<string, Bucket>();
  private flushing?: Promise<void>;
  /** Calls not counted since the last flush, as the key cap was reached. */
  private dropped = 0;

  record(bot: string, input: string, result: Outcome, at = new Date()): void {
    if (bot.startsWith("builder:")) return;
    const domain = fetchDomain(input);
    if (!domain) return;
    const day = at.toISOString().slice(0, 10);
    const key = JSON.stringify([day, bot, domain]);
    let row = this.pending.get(key);
    if (!row) {
      if (this.pending.size >= FETCH_HOSTS_MAX_KEYS) { this.dropped++; return; }
      row = { day, bot_id: bot, domain, first_seen: at.toISOString(), calls: 0, ok: 0, auth: 0, rate_limited: 0, server_error: 0, network_error: 0, html_for_json: 0 };
      this.pending.set(key, row);
    }
    if (at.toISOString() < row.first_seen) row.first_seen = at.toISOString();
    row.calls++;
    const status = result.status;
    if (status === undefined) row.network_error++;
    else if (status >= 200 && status < 400) row.ok++;
    else if (status === 401 || status === 403) row.auth++;
    else if (status === 429) row.rate_limited++;
    else if (status >= 500 && status < 600) row.server_error++;
    if (/^text\/html(?:\s*;|\s*$)/i.test(result.contentType ?? "") && /json/i.test(result.accept ?? "")) row.html_for_json++;
  }

  snapshot(): Bucket[] { return [...this.pending.values()].map(row => ({ ...row })); }

  async flush(db: Pick<Db, "query">): Promise<void> {
    // Another flush's failure is its caller's: this one still writes what is pending.
    if (this.flushing) { await this.flushing.catch(() => {}); return this.flush(db); }
    if (this.dropped) {
      console.error(JSON.stringify({ type: "fetch_hosts_dropped", calls: this.dropped, keys: FETCH_HOSTS_MAX_KEYS }));
      this.dropped = 0;
    }
    if (!this.pending.size) return;
    const batch = this.pending;
    this.pending = new Map();
    this.flushing = (async () => {
      try {
        // Join current bots: builder downloads and bots deleted before the flush cannot create rows. Rows go in key
        // order so nodes flushing the same keys at once lock them in the same order (no deadlock).
        await db.query(`insert into bot_fetch_hosts(day,bot_id,domain,first_seen,${COUNTERS.join(",")})
          select r.day,r.bot_id,r.domain,r.first_seen,${COUNTERS.map(c => `r.${c}`).join(",")}
          from jsonb_to_recordset($1::jsonb) as r(day date,bot_id text,domain text,first_seen timestamptz,${COUNTERS.map(c => `${c} bigint`).join(",")})
          join app_bots b on b.bot=r.bot_id
          order by r.day,r.bot_id,r.domain
          on conflict(day,bot_id,domain) do update set
          first_seen=least(bot_fetch_hosts.first_seen,excluded.first_seen),
          ${COUNTERS.map(c => `${c}=bot_fetch_hosts.${c}+excluded.${c}`).join(",")}`, [JSON.stringify([...batch.values()])]);
      } catch (error) {
        // Back for the next flush. Past the cap the newer rows win and the rest are dropped. A write that committed
        // but whose reply was lost is counted again: these are rough figures.
        for (const [key, row] of batch) {
          const newer = this.pending.get(key);
          if (newer) {
            for (const c of COUNTERS) newer[c] += row[c];
            if (row.first_seen < newer.first_seen) newer.first_seen = row.first_seen;
          } else if (this.pending.size < FETCH_HOSTS_MAX_KEYS) this.pending.set(key, row);
          else this.dropped += row.calls;
        }
        throw error;
      }
    })();
    try { await this.flushing; } finally { this.flushing = undefined; }
  }
}

export async function pruneFetchHosts(db: Pick<Db, "query">): Promise<void> {
  await db.query("delete from bot_fetch_hosts where day < (now() at time zone 'utc')::date - 29");
}

/** Today and the preceding days, outside the team. First seen is within the retained 30-day history. */
export async function fetchHosts(db: Pick<Db, "query">, team: string[], days: number) {
  const { rows } = await db.query(`with eligible as (
      select h.*, b.owner from bot_fetch_hosts h join app_bots b on b.bot=h.bot_id
      where not ${TEAM_SQL("b.owner")}
    ), firsts as (select domain,min(first_seen) first_seen from eligible group by domain)
    select e.domain,count(distinct bot_id)::int bots,count(distinct owner)::int owners,
      ${COUNTERS.map(c => `sum(${c})::float8 ${c}`).join(",")}, f.first_seen
    from eligible e join firsts f using(domain)
    where day >= (now() at time zone 'utc')::date - ($2::int - 1)
    group by e.domain,f.first_seen order by bots desc,calls desc,e.domain`, [team, days]);
  return rows.map(row => ({ ...row, first_seen: row.first_seen.toISOString(),
    ...Object.fromEntries(COUNTERS.filter(c => c !== "calls").map(c => [`${c}_rate`, row[c] / row.calls])),
    // HTML can overlap an HTTP failure; do not count it twice. Other HTTP statuses also fail.
    failure_rate: (row.calls - row.ok) / row.calls,
  }));
}
