/**
 * A SQLite worker thread (worker-pool.ts): it holds the local databases of the bots pinned to it (local-db.ts) and runs
 * their operations one at a time, in the order they arrive. A bot's slow statement stalls only this thread.
 */
import { parentPort } from "node:worker_threads";
import { LocalDatabase, type IdleFile, type RestoreInput } from "./local-db.ts";

export interface Request { id: number; handle: string; op: string; args: unknown[] }
export type Response = { id: number; result: unknown } | { id: number; error: { name: string; message: string; code?: string } };

/** By handle: one per BotDatabase, so two nodes in one process (tests) never share an entry. */
const databases = new Map<string, LocalDatabase>();

function run({ handle, op, args }: Request): unknown {
  if (op === "restore") {
    const [path, limits, input] = args as [...ConstructorParameters<typeof LocalDatabase>, RestoreInput];
    let database = databases.get(handle);
    if (!database) databases.set(handle, database = new LocalDatabase(path, limits));
    return database.restore(input);
  }
  if (op === "reopen") {
    const [path, limits, file] = args as [...ConstructorParameters<typeof LocalDatabase>, IdleFile];
    const database = new LocalDatabase(path, limits);
    if (!database.reopen(file)) return false;
    databases.set(handle, database);
    return true;
  }
  const database = databases.get(handle);
  if (op === "closeIdle") {
    try { return database?.closeIdle(); }
    finally { databases.delete(handle); }
  }
  if (op === "close") {
    database?.close();
    databases.delete(handle);
    return undefined;
  }
  if (!database) throw new Error("The database is not open on its SQLite worker");
  switch (op) {
    case "migrate": return database.migrate(args[0] as string[]);
    case "begin": return database.begin(args[0] === true);
    case "exec": return database.exec(args[0] as string, args[1] as never);
    case "query": return database.query(args[0] as string, args[1] as never);
    case "beginTransaction": return database.beginTransaction();
    case "commitTransaction": return database.commitTransaction(args[0] as number | undefined);
    case "rollbackTransaction": return database.rollbackTransaction(args[0] as number | undefined);
    case "delivered": return database.delivered(args[0] as string);
    case "prepareCommit": return database.prepareCommit(args[0] as string | undefined, args[1] as never);
    case "pageCall": return database.pageCall(args[0] as string);
    case "finishCommit": return database.finishCommit(args[0] as never);
    case "abort": return database.abort();
    case "snapshot": return database.snapshot(args[0] as number);
    case "exportTo": return database.exportTo(args[0] as string);
    default: throw new Error(`Unknown SQLite worker operation ${op}`);
  }
}

parentPort!.on("message", (request: Request) => {
  let response: Response;
  try { response = { id: request.id, result: run(request) }; }
  catch (error) {
    const { name, message, code } = error as Error & { code?: string };
    response = { id: request.id, error: { name: name ?? "Error", message: message ?? String(error), ...(typeof code === "string" ? { code } : {}) } };
  }
  parentPort!.postMessage(response);
});
