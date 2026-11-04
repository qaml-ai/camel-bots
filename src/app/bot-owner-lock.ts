import { transaction, type Db, type Sql } from "../db.ts";

/** Serializes writer provisioning and policy transitions, never the agent's ordinary tool calls. */
export async function lockBotOwner(sql: Pick<Sql, "query">, bot: string): Promise<void> {
  await sql.query("select pg_advisory_xact_lock(hashtext('bot-authoring:' || coalesce(current_schema(), '')),hashtext($1))", [bot]);
}

export function withBotOwnerLock<T>(db: Db, bot: string, work: () => Promise<T>): Promise<T> {
  return transaction(db, async sql => { await lockBotOwner(sql,bot); return work(); });
}
