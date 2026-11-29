/**
 * Production Cloudflare Worker entrypoint for `camel-bots-worker`.
 *
 * Keeps Durable Object (`SharedGatewayDO`, `AppGatewayPoolDO`) and Worker cold-start CPU tiny (<30 ms)
 * by lazily importing the full control-plane module (`./worker-node.ts`, which bundles TypeScript, API,
 * Builder, and Ops) on first `fetch`/`scheduled`/`queue` invocation rather than at module evaluation time.
 */

export { SharedGatewayDO } from "./gateway-do.ts";
export { AppGatewayPoolDO } from "./app-gateway-pool-do.ts";
export { BotLimitsDO } from "./bot-limits-do.ts";
export { PublicRateLimitDO } from "./public-rate-limit-do.ts";

import type {
  WorkerEnv,
  WorkerExecutionContextLike,
  WorkerScheduledControllerLike,
} from "./worker-node.ts";
import type { QueueMessageBatchLike, WorkerQueueJob } from "./request-scope.ts";

let workerNodeModule: typeof import("./worker-node.ts") | undefined;

async function loadWorkerNode(): Promise<typeof import("./worker-node.ts")> {
  // Cache the resolved module object (never cache an in-flight I/O promise across requests).
  if (workerNodeModule) return workerNodeModule;
  const mod = await import("./worker-node.ts");
  workerNodeModule = mod;
  return mod;
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<Response> {
    const { handleWorkerRequest } = await loadWorkerNode();
    return handleWorkerRequest(request, env, ctx);
  },

  async scheduled(
    controller: WorkerScheduledControllerLike,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<void> {
    const { runWorkerScheduled } = await loadWorkerNode();
    const summary = await runWorkerScheduled(controller, env, ctx);
    console.log(JSON.stringify({ type: "cf_worker_cron_tick", ...summary }));
  },

  async queue(
    batch: QueueMessageBatchLike<WorkerQueueJob>,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<void> {
    const { handleWorkerQueue } = await loadWorkerNode();
    const summary = await handleWorkerQueue(batch, env, ctx);
    console.log(JSON.stringify({ type: "cf_worker_queue_batch", ...summary }));
  },
};
