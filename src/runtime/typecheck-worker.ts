/**
 * A typecheck worker process (build.ts): it typechecks bots' files, one job at a time, off the node's event loop and
 * out of its heap. The standard library and the SDK, parsed once (typecheck.ts), stay parsed here between jobs.
 */
import { checkTypes, type TypeProblem } from "./typecheck.ts";

export type Job = { sources: Record<string, string>; limit: number };
export type Response = { result: TypeProblem[] } | { error: { name: string; message: string } };

process.on("message", (job: Job) => {
  try {
    const result = checkTypes(job.sources, job.limit);
    process.send!({ result } satisfies Response);
  } catch (error) {
    process.send!({ error: { name: (error as Error).name ?? "Error", message: (error as Error).message ?? String(error) } } satisfies Response);
  }
});
// The node is gone: so is this.
process.on("disconnect", () => process.exit(0));
