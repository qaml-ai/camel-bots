import { transaction, type Db, type Sql } from "../db.ts";
import { scrub } from "../ops/events.ts";
import { sendDmPauseAlert } from "../ops/dm-pause-email.ts";
import type { WatcherMail } from "../ops/watcher.ts";

export type DmSource =
  | { kind: "bot"; bot: string; guild: string | null; name?: string; owner?: string; person?: string }
  | { kind: "camel-builder"; person: string }
  | { kind: "notice"; notice: string; person?: string };
export const LIMITED_STOP_PEOPLE = 3;
export const LIMITED_STOP_MINUTES = 15;
export type DmTrigger = { code: number; message: string; people?: number; minutes?: number } & Partial<DmSource>;

export interface DmStop {
  app: string; code: number | null; until: Date | null; stopped_at: Date; stopped_by: string | null;
  reason: string | null; trigger: DmTrigger | null;
}
// Old nodes check the deadline and call getTime() on it. Keep a real date in storage.
const UNTIL_RESUMED = "timestamptz '9999-12-31 00:00:00+00'";
const deadline = `case when app <> 'camel' then nullif(until, ${UNTIL_RESUMED}) end as until`;
const columns = `app, code, ${deadline}, stopped_at, stopped_by, reason, trigger`;
const active = "app = 'camel' or until > now()";
export async function activeDmStops(db: Db): Promise<DmStop[]> {
  return (await db.query<DmStop>(`select ${columns} from app_dm_stops where ${active} order by app`)).rows;
}

export class AppDmsStopped extends Error {
  readonly code: number | null;
  readonly until: Date | null;
  constructor(app: string, code: number | null, until: Date | null) {
    super(code === null ? "Not sent: the team has paused DMs from this app."
      : app === "camel" ? "Not sent: Discord isn't letting Camel's app send DMs right now. Try again later."
      : `Not sent: Discord isn't letting this bot's app send DMs right now (Discord's code ${code}). Try again later.`);
    this.code = code;
    this.until = until;
  }
}

type PauseResult = { stop: DmStop; changed: boolean; event?: string };
type Cached = { expires: number; stop?: Pick<DmStop, "code" | "until"> };
const caches = new WeakMap<Db, Map<string, Cached>>();
const settings = new WeakMap<Db, { camelIds: string[]; mail?: WatcherMail }>();
const CACHE_MS = 10_000;

export function configureDmStops(db: Db, camelIds: string[], mail?: WatcherMail) {
  settings.set(db, { camelIds, mail });
}

export type DmOperator = { by: string; via: "ops-api" | "ops-mcp"; node?: string };

/** All clients for an app share its stop, including clients on other nodes. */
export class AppDmStops {
  readonly db: Db;
  readonly app: string;
  readonly #cache: Map<string, Cached>;
  constructor(db: Db, app: string) {
    this.db = db;
    this.app = settings.get(db)?.camelIds.includes(app) ? "camel" : app;
    this.#cache = caches.get(db) ?? new Map();
    caches.set(db, this.#cache);
  }

  async check() {
    for (;;) {
      const now = Date.now();
      const cached = this.#cache.get(this.app);
      if (cached && cached.expires > now) {
        if (cached.stop) throw new AppDmsStopped(this.app, cached.stop.code, cached.stop.until);
        return;
      }
      const { rows: [stop] } = await this.db.query<Pick<DmStop, "code" | "until">>(
        `select code, ${deadline} from app_dm_stops where app = $1 and (${active})`, [this.app]);
      // A pause or resume committed on this node while the read was in flight.
      if (cached !== this.#cache.get(this.app)) continue;
      this.#cache.set(this.app, { expires: Math.min(now + CACHE_MS, stop?.until?.getTime() ?? Infinity), stop });
      if (stop) throw new AppDmsStopped(this.app, stop.code, stop.until);
      return;
    }
  }

  async stop(code: number, message = "", source?: DmSource): Promise<never> {
    const trigger = { ...source, code, message: scrub(message, 1000) };
    const result = await transaction(this.db, sql => this.#pause(sql, trigger, null, null));
    return this.#stopped(result);
  }

  /**
   * Discord's 340002 for one recipient: that person's delivery ends (the caller throws their refusal). The app pauses
   * only once LIMITED_STOP_PEOPLE different people got it within LIMITED_STOP_MINUTES, counted since the last resume;
   * then later DMs fail on check(). Whether this one paused the app.
   */
  async limited(recipient: string, message = "", source?: DmSource): Promise<boolean> {
    const trigger = { ...source, code: 340002, message: scrub(message, 1000) };
    const result = await transaction(this.db, async sql => {
      // Concurrent refusals on different nodes must see each other's committed recipients.
      await sql.query("select pg_advisory_xact_lock(hashtextextended('app_dm_limited:' || $1, 0))", [this.app]);
      await sql.query("insert into ops_events (kind, subject, detail) values ('app_dm_limited', $1, $2)",
        [this.app, { ...trigger, recipient }]);
      // Since an operator's resume only: a refusal from before it can't pause the app again on the next one.
      const { rows: [{ people }] } = await sql.query<{ people: number }>(`select count(distinct detail->>'recipient')::int as people
        from ops_events where kind = 'app_dm_limited' and subject = $1 and at > greatest(clock_timestamp() - interval '${LIMITED_STOP_MINUTES} minutes',
          coalesce((select max(at) from ops_events where kind = 'app_dms_resumed' and subject = $1), '-infinity'))`, [this.app]);
      if (people >= LIMITED_STOP_PEOPLE) return this.#pause(sql, { ...trigger, people, minutes: LIMITED_STOP_MINUTES }, null, null);
    });
    if (result) this.#afterPause(result);
    return !!result;
  }

  #stopped(result: PauseResult): never {
    this.#afterPause(result);
    throw new AppDmsStopped(this.app, result.stop.code, result.stop.until);
  }

  async pause(reason: string, operator: DmOperator) {
    const result = await transaction(this.db, sql => this.#pause(sql, null, scrub(reason, 1000), operator));
    this.#afterPause(result);
    return { app: this.app, paused: true, changed: result.changed };
  }

  async #pause(sql: Sql, trigger: DmTrigger | null, reason: string | null, operator: DmOperator | null): Promise<PauseResult> {
    if (trigger?.kind === "bot") {
      const { rows: [bot] } = await sql.query("select d.name, b.owner from discord_bots d left join app_bots b using(bot) where d.bot = $1", [trigger.bot]);
      if (bot) Object.assign(trigger, { name: scrub(bot.name), owner: bot.owner });
    }
    const { rows: [created] } = await sql.query<DmStop>(`insert into app_dm_stops (app, code, until, stopped_by, reason, trigger)
      values ($1, $2, case when $1 = 'camel' or $3::text is not null then ${UNTIL_RESUMED} else now() + interval '1 hour' end, $3, $4, $5)
      on conflict (app) do update set code = excluded.code, until = excluded.until, stopped_at = excluded.stopped_at,
        stopped_by = excluded.stopped_by, reason = excluded.reason, trigger = excluded.trigger
      where app_dm_stops.app <> 'camel' and (app_dm_stops.until <= now() or
        (excluded.stopped_by is not null and app_dm_stops.until <> ${UNTIL_RESUMED}))
      returning ${columns}`, [this.app, trigger?.code ?? null, operator?.by ?? null, reason ?? trigger?.message ?? null, trigger]);
    let event: string | undefined;
    if (created || operator) {
      const kind = created ? "app_dms_stopped" : "ops_dm_pause";
      const { rows: [audit] } = await sql.query("insert into ops_events (kind, subject, detail, node) values ($1,$2,$3,$4) returning id",
        [kind, this.app, { code: created?.code, until: created?.until, trigger, reason, ...operator, changed: !!created,
          ...(created && this.app === "camel" ? { alert: "pending" } : {}) }, operator?.node ?? null]);
      event = audit.id;
    }
    const stop = created ?? (await sql.query<DmStop>(`select ${columns} from app_dm_stops where app = $1`, [this.app])).rows[0]!;
    return { stop, changed: !!created, event };
  }

  #afterPause(result: PauseResult) {
    this.#cache.set(this.app, { expires: 0 });
    if (result.changed) {
      console.log(JSON.stringify({ type: "metric", name: "app_dms_stopped", app: this.app, code: result.stop.code }));
      // The sender logs failures. The committed event is available to the watcher even if this process exits.
      if (this.app === "camel") void sendDmPauseAlert(this.db, settings.get(this.db)?.mail, result.event);
    }
  }

  async resume(note: string | undefined, operator: DmOperator) {
    const changed = await transaction(this.db, async sql => {
      // limited() counts under this lock: a refusal in flight now either counts before the resume or after it.
      await sql.query("select pg_advisory_xact_lock(hashtextextended('app_dm_limited:' || $1, 0))", [this.app]);
      const { rows: [removed] } = await sql.query(`delete from app_dm_stops where app = $1 returning ${active} as active`, [this.app]);
      const changed = removed?.active === true;
      await sql.query("insert into ops_events (kind, subject, detail, node) values ($1,$2,$3,$4)",
        [changed ? "app_dms_resumed" : "ops_dm_resume", this.app, { ...operator, note: note ? scrub(note, 1000) : null, changed }, operator.node ?? null]);
      return changed;
    });
    this.#cache.set(this.app, { expires: 0 });
    return { app: this.app, paused: false, changed };
  }
}
