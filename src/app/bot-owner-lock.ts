import { transaction, type Db, type Sql } from "../db.ts";
import { AsyncLocalStorage } from "node:async_hooks";

/** Serializes writer provisioning and policy transitions, never the agent's ordinary tool calls. */
export async function lockBotOwner(sql: Pick<Sql, "query">, bot: string): Promise<void> {
  await sql.query("select pg_advisory_xact_lock(hashtext('bot-authoring:' || coalesce(current_schema(), '')),hashtext($1))", [bot]);
}

// Provisioning uses the pool again for short runtime/DB operations. Only one local admission holds a
// connection; all other admissions wait in memory, leaving connections for serving ordinary requests.
const admissions = new WeakMap<Db, Promise<void>>();
const heldLocks = new AsyncLocalStorage<ReadonlyArray<{db:Db;bot:string;active:boolean}>>();
export function withBotOwnerLock<T>(db: Db, bot: string, work: () => Promise<T>): Promise<T> {
  const held=heldLocks.getStore() ?? [];
  if(held.some(lock=>lock.active && lock.db===db && lock.bot===bot)) return work();
  const turn=(admissions.get(db) ?? Promise.resolve()).then(async()=>{
    for(;;) {
      const result=await transaction(db,async sql=>{
        const {rows:[row]}=await sql.query("select pg_try_advisory_xact_lock(hashtext('bot-authoring:' || coalesce(current_schema(), '')),hashtext($1)) as acquired",[bot]);
        if(!row.acquired) return {acquired:false as const};
        const lease={db,bot,active:true};
        try { return {acquired:true as const,value:await heldLocks.run([...held,lease],work)}; }
        finally { lease.active=false; }
      });
      if(result.acquired) return result.value;
      // A different process is transitioning this bot; release the connection while it finishes.
      await new Promise(resolve=>setTimeout(resolve,25));
    }
  });
  const done=turn.then(()=>undefined,()=>undefined);
  admissions.set(db,done);
  void done.then(()=>{if(admissions.get(db)===done) admissions.delete(db);});
  return turn;
}
