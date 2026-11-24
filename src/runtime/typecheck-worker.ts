/**
 * A typecheck worker process (build.ts): it typechecks bots' files, one job at a time, off the node's event loop and
 * out of its heap. The standard library, the SDK, and the incremental builder program stay warm here between jobs.
 */
import { checkTypes, warmupTypecheck, type TypeProblem } from "./typecheck.ts";

export type Job = { sources: Record<string, string>; limit: number };
export type Response = { ready: true } | { result: TypeProblem[] } | { error: { name: string; message: string } };

/**
 * Collect unreachable compiler state once idle for 25 ms (build.ts starts this with --expose-gc). The incremental
 * program stays alive until the heap guard in typecheck.ts trips, so back-to-back checks skip GC and run in milliseconds.
 */
const collect = (globalThis as { gc?: () => void }).gc;
let pending: ReturnType<typeof setTimeout> | undefined;
const collectNow = () => { pending = undefined; collect!(); };

process.on("message", (job: Job) => {
  if (pending) { clearTimeout(pending); pending = undefined; }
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

// Warm up lib.es2023.*.d.ts + bot-sdk.d.ts before signaling ready so cold boot is never billed against a job's wallMs.
warmupTypecheck();
process.send!({ ready: true } satisfies Response);
