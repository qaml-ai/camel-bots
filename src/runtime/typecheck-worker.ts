/**
 * A typecheck worker process (build.ts): it typechecks bots' files, one job at a time, off the node's event loop and
 * out of its heap. The standard library and the SDK, parsed once (typecheck.ts), stay parsed here between jobs.
 */
import { checkTypes, type TypeProblem } from "./typecheck.ts";

export type Job = { sources: Record<string, string>; limit: number };
export type Response = { result: TypeProblem[] } | { error: { name: string; message: string } };

/**
 * A full collection between jobs (build.ts starts this with --expose-gc). A finished check's program is garbage, but
 * V8's optimizing compiler can hold it for a moment after the answer, and once the next check has started, V8's own
 * collections keep it until that check ends: the worker then holds two checks' types (268 MB in place of 172 for the
 * catalog's all-in-one bot). Collected after 25 ms idle, or as the next job starts if it comes sooner, it goes. A
 * collection takes about 20 ms.
 */
const collect = (globalThis as { gc?: () => void }).gc;
let pending: ReturnType<typeof setTimeout> | undefined;
const collectNow = () => { pending = undefined; collect!(); };

process.on("message", (job: Job) => {
  if (pending) { clearTimeout(pending); collectNow(); }
  let response: Response;
  try {
    response = { result: checkTypes(job.sources, job.limit) };
  } catch (error) {
    response = { error: { name: (error as Error).name ?? "Error", message: (error as Error).message ?? String(error) } };
  }
  process.send!(response);
  if (collect) pending = setTimeout(collectNow, 25);
});
// The node is gone: so is this.
process.on("disconnect", () => process.exit(0));
