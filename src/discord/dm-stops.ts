import { transaction, type Db } from "../db.ts";

export class AppDmsStopped extends Error {
  readonly code: number;
  readonly until: Date;
  constructor(app: string, code: number, until: Date) {
    super(app === "camel" ? "Not sent: Discord isn't letting Camel's app send DMs right now. Try again later."
      : `Not sent: Discord isn't letting this bot's app send DMs right now (Discord's code ${code}). Try again later.`);
    this.code = code;
    this.until = until;
  }
}

type Stop = { code: number; until: Date };
type Cached = { expires: number; stop?: Stop };
const caches = new WeakMap<Db, Map<string, Cached>>();
const CACHE_MS = 10_000;

/** All clients for an app share its stop, including clients on other nodes. */
export class AppDmStops {
  readonly db: Db;
  readonly app: string;
  readonly #cache: Map<string, Cached>;
  constructor(db: Db, app: string) {
    this.db = db;
    this.app = app;
    this.#cache = caches.get(db) ?? new Map();
    caches.set(db, this.#cache);
  }

  async check() {
    const now = Date.now();
    let cached = this.#cache.get(this.app);
    if (!cached || cached.expires <= now) {
      const { rows: [stop] } = await this.db.query<Stop>("select code, until from app_dm_stops where app = $1 and until > now()", [this.app]);
      // A concurrent stop on this node wins over an older read.
      if (cached === this.#cache.get(this.app)) {
        this.#cache.set(this.app, { expires: Math.min(now + CACHE_MS, stop?.until.getTime() ?? Infinity), ...(stop ? { stop } : {}) });
      }
      cached = this.#cache.get(this.app);
    }
    if (cached?.stop && cached.stop.until.getTime() > Date.now()) throw new AppDmsStopped(this.app, cached.stop.code, cached.stop.until);
  }

  async stop(code: number): Promise<never> {
    const { fresh, stop } = await transaction(this.db, async sql => {
      const { rows: [created] } = await sql.query<Stop>(`insert into app_dm_stops (app, code, until) values ($1,$2,now() + interval '1 hour')
        on conflict (app) do update set code = excluded.code, until = excluded.until where app_dm_stops.until <= now() returning code, until`, [this.app, code]);
      if (created) await sql.query("insert into ops_events (kind, subject, detail) values ('app_dms_stopped',$1,$2)", [this.app, JSON.stringify({ code })]);
      const stop = created ?? (await sql.query<Stop>("select code, until from app_dm_stops where app = $1", [this.app])).rows[0]!;
      return { fresh: !!created, stop };
    });
    this.#cache.set(this.app, { expires: Math.min(Date.now() + CACHE_MS, stop.until.getTime()), stop });
    if (fresh) console.log(JSON.stringify({ type: "metric", name: "app_dms_stopped", app: this.app, code }));
    throw new AppDmsStopped(this.app, stop.code, stop.until);
  }
}
