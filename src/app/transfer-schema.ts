import type { Db, Sql } from "../db.ts";
import { deleteBatched } from "../storage/batched-delete.ts";

// Workers create a new pool per request. Only remember presence, and keep search paths independent.
const readyConnections = new Set<string>();
const readyPools = new WeakSet<Db | Sql>();
export async function hasTransferSchema(db: Db | Sql, sql: Db | Sql = db): Promise<boolean> {
  if (readyPools.has(db)) return true;
  const config = (db as Db).options;
  const key = config?.connectionString && JSON.stringify([config.connectionString, config.options]);
  if (key && readyConnections.has(key)) return true;
  const { rows: [row] } = await sql.query<{ ready: boolean }>("select to_regclass('bot_transfers') is not null as ready");
  if (row?.ready !== true) return false;
  readyPools.add(db);
  if (key) readyConnections.add(key);
  return true;
}

/** Hold through an owner notice send or an ownership swap, before taking any bot row locks. */
export const lockOwnerNotice = (sql: Sql, bot: string) =>
  sql.query("select pg_advisory_xact_lock(hashtext('bot-owner-notice:' || current_schema()), hashtext($1))", [bot]);

/** Batched like the other hourly prunes (src/storage/batched-delete.ts); returns how many rows went. */
export async function pruneTransferLimits(db: Db): Promise<number> {
  return await hasTransferSchema(db) ? deleteBatched(db, "bot_transfer_limits", "s.started_at < now() - interval '1 day'") : 0;
}

/** A received bot cannot qualify its owner for a publication bonus. */
export const neverTransferred = (enabled: boolean, bot: string, at?: string) => enabled
  ? `not exists (select 1 from bot_transfers x where x.bot = ${bot} and x.outcome = 'accepted'${at ? ` and x.ended_at <= ${at}` : ""})`
  : "true";
