import pg from "pg";
import { transaction, type Db } from "../db.ts";

// Waiting for another purchase must leave the pool free for the lock holder.
export async function withOwnerLock<T>(db: Db, owner: string, work: () => Promise<T>): Promise<T> {
  if (!db.options) {
    return transaction(db, async sql => {
      await sql.query("select pg_advisory_xact_lock(hashtextextended('purchases:' || $1, 0))", [owner]);
      return work();
    });
  }
  const lockClient = new pg.Client(db.options);
  lockClient.on("error", () => {});
  let began = false;
  try {
    await lockClient.connect();
    await lockClient.query("begin");
    began = true;
    await lockClient.query("select pg_advisory_xact_lock(hashtextextended('purchases:' || $1, 0))", [owner]);
    const result = await work();
    await lockClient.query("commit");
    return result;
  } catch (error) {
    if (began) await lockClient.query("rollback").catch(() => {});
    throw error;
  } finally {
    await lockClient.end().catch(() => {});
  }
}
