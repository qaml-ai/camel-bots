import { AsyncLocalStorage } from "node:async_hooks";
import { transaction, type Db } from "../db.ts";

const admissions = new WeakMap<Db, Promise<void>>();
const held = new AsyncLocalStorage<{ db: Db; app: string; active: boolean }>();

/** Attachments and credential writes share this lock. Acquire the bot lock first, when there is one. */
export function withDiscordAppLock<T>(db: Db, app: string, work: () => Promise<T>): Promise<T> {
  const parent = held.getStore();
  if (parent?.active && parent.db === db && parent.app === app) return work();
  const turn = (admissions.get(db) ?? Promise.resolve()).then(async () => {
    for (;;) {
      const result = await transaction(db, async sql => {
        const { rows: [row] } = await sql.query("select pg_try_advisory_xact_lock(hashtext('discord-app:' || coalesce(current_schema(), '')),hashtext($1)) as acquired", [app]);
        if (!row.acquired) return { acquired: false as const };
        const lease = { db, app, active: true };
        try { return { acquired: true as const, value: await held.run(lease, work) }; }
        finally { lease.active = false; }
      });
      if (result.acquired) return result.value;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  });
  const done = turn.then(() => undefined, () => undefined);
  admissions.set(db, done);
  void done.then(() => { if (admissions.get(db) === done) admissions.delete(db); });
  return turn;
}
