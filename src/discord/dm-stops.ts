import { transaction, type Db } from "../db.ts";

export class AppDmsStopped extends Error {
  readonly code: number;
  constructor(app: string, code: number) {
    super(app === "camel" ? "Not sent: Discord isn't letting Camel's app send DMs right now. Try again later."
      : `Not sent: Discord isn't letting this bot's app send DMs right now (Discord's code ${code}). Try again later.`);
    this.code = code;
  }
}

/** All clients for an app share its stop, including clients on other nodes. */
export class AppDmStops {
  readonly db: Db;
  readonly app: string;
  constructor(db: Db, app: string) { this.db = db; this.app = app; }

  async check() {
    const { rows: [stop] } = await this.db.query("select code from app_dm_stops where app = $1 and until > now()", [this.app]);
    if (stop) throw new AppDmsStopped(this.app, stop.code);
  }

  async stop(code: number): Promise<never> {
    const fresh = await transaction(this.db, async sql => {
      const { rowCount } = await sql.query(`insert into app_dm_stops (app, code, until) values ($1,$2,now() + interval '1 hour')
        on conflict (app) do update set code = excluded.code, until = excluded.until where app_dm_stops.until <= now()`, [this.app, code]);
      if (rowCount) await sql.query("insert into ops_events (kind, subject, detail) values ('app_dms_stopped',$1,$2)", [this.app, JSON.stringify({ code })]);
      return !!rowCount;
    });
    if (fresh) console.log(JSON.stringify({ type: "metric", name: "app_dms_stopped", app: this.app, code }));
    throw new AppDmsStopped(this.app, code);
  }
}
