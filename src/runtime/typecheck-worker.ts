/**
 * A typecheck worker thread (build.ts): it typechecks bots' files, one job at a time, off the node's event loop. The
 * standard library and the SDK, parsed once (typecheck.ts), stay parsed here between jobs.
 */
import { parentPort } from "node:worker_threads";
import { checkTypes, type TypeProblem } from "./typecheck.ts";

export type Job = { sources: Record<string, string>; limit: number };
export type Response = { result: TypeProblem[] } | { error: { name: string; message: string } };

parentPort!.on("message", (job: Job) => {
  try {
    const result = checkTypes(job.sources, job.limit);
    parentPort!.postMessage({ result } satisfies Response);
  } catch (error) {
    parentPort!.postMessage({ error: { name: (error as Error).name ?? "Error", message: (error as Error).message ?? String(error) } } satisfies Response);
  }
});
