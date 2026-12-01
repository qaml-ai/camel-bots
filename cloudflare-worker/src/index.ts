/**
 * Entrypoint for `camel-bots-worker` — 100% container-free Cloudflare Workers + Workflows + Durable Objects control plane.
 *
 * Exports:
 * - `GatewayControlDO`: hibernating control-plane Durable Object for unified Discord Gateway Workflows (shared shards + BYO app buckets)
 * - `GatewayBucketEngine` & `runGatewayWorkflow`: unified Discord Gateway Workflow engine
 * - `BotLimitsDO`: one Durable Object per bot holding its abuse caps' windows across isolates
 * - `PublicRateLimitDO`: atomic per-address and per-Activity admission limits across isolates
 * - `default.fetch`: HTTP router (healthz, Discord Interactions, internal gateway dispatch/status,
 *   voice service forwarding, webhooks, Ops API & MCP, full Web API & OAuth/MCP, agent tools, R2 pictures, SPA)
 * - `default.scheduled`: 1-minute Cron Trigger reconciling Gateways and firing due bot schedules
 */

export { GatewayControlDO, type GatewayWorkflowParams } from "./gateway-control-do.ts";
export { GatewayBucketEngine, appSpecFromPoolSpec, sharedSpecFromConfig } from "./gateway-engine.ts";
export { runGatewayWorkflow, DEFAULT_WORKFLOW_MAX_CYCLES } from "./gateway-workflow.ts";
export { BotLimitsDO } from "./bot-limits-do.ts";
export { PublicRateLimitDO } from "./public-rate-limit-do.ts";
export { SchedulerDO } from "./scheduler-do.ts";
export {
  RequestScope,
  packScheduleQueueJobs,
  runPool,
  sendQueueBatches,
  type QueueMessageBatchLike,
  type QueueMessageLike,
  type QueueProducerLike,
  type QueueSendBatchItem,
  type RunPoolOptions,
  type ScheduleDispatchItem,
  type WorkerQueueJob,
} from "./request-scope.ts";
export {
  createWorkerVoice,
  joinsByItself,
  sendGatewayVoiceState,
  staleWorkerVoiceCall,
  type WorkerVoiceController,
  type WorkerVoiceDeps,
} from "./worker-voice.ts";
export {
  WorkerAesTokenVault,
  WorkerInbox,
  createEnvFetch,
  createWorkerIsolateCaches,
  createWorkerMailer,
  createWorkerNode,
  createWorkerVoiceProxy,
  claimScheduleWave,
  handleWorkerQueue,
  handleWorkerRequest,
  readSharedAppFlags,
  runWorkerScheduled,
  scheduleDispatchItem,
  settleThrownAlarm,
  wrapFetchForWorkers,
  ALARM_WAKE_WITHIN_MS,
  INBOX_ABANDON_BATCH,
  INBOX_SWEEP_BATCH,
  INBOX_SWEEP_BUDGET_MS,
  INBOX_SWEEP_MAX_BATCHES,
  INBOX_SWEEP_PER_BOT,
  INVOCATION_HEARTBEAT_MS,
  INVOCATION_LEASE_MS,
  WORKER_INBOX_LIMITS,
  SCHEDULE_BATCH_CONCURRENCY,
  SCHEDULE_CLAIMERS,
  SCHEDULE_CLAIM_ROWS,
  SCHEDULE_PACK_SIZE,
  type DurableObjectIdLike,
  type DurableObjectNamespaceLike,
  type DurableObjectStubLike,
  type HyperdriveLike,
  type QueueBatchSummary,
  type ScheduledTickSummary,
  type WorkerEnv,
  type WorkerExecutionContextLike,
  type WorkerIsolateCaches,
  type WorkerMailer,
  type WorkerNode,
  type WorkerNodeOptions,
  type WorkerOutgoingMail,
  type WorkerScheduledControllerLike,
  type WorkerVoiceProxy,
} from "./worker-node.ts";

import {
  handleWorkerQueue,
  handleWorkerRequest,
  runWorkerScheduled,
  type WorkerEnv,
  type WorkerExecutionContextLike,
  type WorkerScheduledControllerLike,
} from "./worker-node.ts";
import type { QueueMessageBatchLike, WorkerQueueJob } from "./request-scope.ts";

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<Response> {
    return handleWorkerRequest(request, env, ctx);
  },

  async scheduled(
    controller: WorkerScheduledControllerLike,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<void> {
    const summary = await runWorkerScheduled(controller, env, ctx);
    console.log(JSON.stringify({ type: "cf_worker_cron_tick", ...summary }));
  },

  async queue(
    batch: QueueMessageBatchLike<WorkerQueueJob>,
    env: WorkerEnv,
    ctx: WorkerExecutionContextLike,
  ): Promise<void> {
    const summary = await handleWorkerQueue(batch, env, ctx);
    console.log(JSON.stringify({ type: "cf_worker_queue_batch", ...summary }));
  },
};
