/**
 * Production Cloudflare Worker entrypoint for `camel-bots-worker`.
 *
 * Keeps Durable Object, Workflow, and Worker cold-start CPU tiny (<30 ms)
 * by lazily importing the full control-plane module (`./worker-node.ts`, which bundles TypeScript, API,
 * Builder, and Ops) on first `fetch`/`scheduled`/`queue` invocation rather than at module evaluation time.
 */

import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import {
  GatewayControlDO as GatewayControlDOImpl,
  type GatewayControlEnv,
  type GatewayWorkflowParams,
} from "./gateway-control-do.ts";
import {
  runGatewayWorkflow,
  type GatewayWorkflowEnv,
  type GatewayWorkflowRunResult,
} from "./gateway-workflow.ts";
import type { DurableObjectStateLike, HibernatableWebSocketLike } from "./gateway-protocol.ts";

export { SharedGatewayDO } from "./gateway-do.ts";
export { AppGatewayPoolDO } from "./app-gateway-pool-do.ts";
export { BotLimitsDO } from "./bot-limits-do.ts";
export { PublicRateLimitDO } from "./public-rate-limit-do.ts";

export class GatewayControlDO extends DurableObject<GatewayControlEnv> {
  readonly #impl: GatewayControlDOImpl;

  constructor(ctx: DurableObjectStateLike, env: GatewayControlEnv) {
    super(ctx, env);
    this.#impl = new GatewayControlDOImpl(ctx, env);
  }

  async fetch(request: Request): Promise<Response> {
    return this.#impl.fetch(request);
  }

  async webSocketMessage(ws: HibernatableWebSocketLike, message: string | ArrayBuffer): Promise<void> {
    return this.#impl.webSocketMessage(ws, message);
  }

  async webSocketClose(ws: HibernatableWebSocketLike): Promise<void> {
    return this.#impl.webSocketClose(ws);
  }

  async webSocketError(ws: HibernatableWebSocketLike): Promise<void> {
    return this.#impl.webSocketError(ws);
  }
}

export class GatewayWorkflow extends WorkflowEntrypoint<GatewayWorkflowEnv, GatewayWorkflowParams> {
  async run(
    event: Readonly<WorkflowEvent<GatewayWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<GatewayWorkflowRunResult> {
    return runGatewayWorkflow(
      { instanceId: event.instanceId, payload: event.payload },
      step,
      this.env,
    );
  }
}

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
