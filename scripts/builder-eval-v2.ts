// Follow production's v2 builders and managers through a turn.
// Clean up what the run made on the eval tenant.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { activityReads } from "./builder-eval-activity.ts";
import { factsOf } from "./builder-eval-grade.ts";
import type { AgentInput } from "@camelai/run";
import { BuilderV2, BUILDER_V2_RUNTIME, builderV2TenantFromEnv, v2RecordFromRun, type BuilderV2Tenant, type V2Run } from "../src/app/builder-v2.ts";
import { CamelRunError } from "../src/app/camelrun.ts";
import type { BuilderApprovals } from "../src/app/builder-approvals.ts";

/**
 * `approvals`: where the harness records the approvals it gives, as camel-bots does for a signed-in person
 * (src/app/builder-approvals.ts): without it the eval node's tools refuse every approved call.
 */
type Connection = { tenant: BuilderV2Tenant; fetch?: typeof globalThis.fetch; approvals?: Pick<BuilderApprovals, "record"> };
const agentPath = (id: string) => "/agents/" + encodeURIComponent(id);
export type Answers = { tools?: readonly string[]; url?: (input: AgentInput) => boolean | Promise<boolean> };
type InputLog = { kind: AgentInput["kind"]; tool: string; url: string | null; message: string; action: "accept" | "decline" | "cancel" };
type Usage = { inputTokens: number; outputTokens: number; cacheReadTokens?: number; costUsd: number; vmMs: number };
type Run = V2Run & { usage: Usage; endedAt?: number };
type Agent = Connection & { agentId: string; owner: string };
type SettleOptions = Agent & { key: string; deadline: number; answers?: Answers };

export async function loadEvalTenant(env: NodeJS.ProcessEnv = process.env) {
  let value = env.EVAL_V2_TENANT;
  if (value === undefined) {
    try {
      value = await readFile(env.EVAL_V2_TENANT_FILE ?? join(homedir(), ".config/camelrun-eval/v2-tenant"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      throw new Error("Missing eval tenant file. Set EVAL_V2_TENANT or write the eval tenant JSON to ~/.config/camelrun-eval/v2-tenant (chmod 600), then run scripts/eval-session.sh start.");
    }
  }
  const tenant = builderV2TenantFromEnv(value)!;
  const printable = /^[\x21-\x7e]+$/;
  if (!printable.test(tenant.tenantId) || !printable.test(tenant.apiKey)) throw new Error("Invalid BUILDER_V2_TENANT configuration");
  return tenant;
}

// The raw run carries its native id and batching information, which the chat projection omits.
async function request<T>(connection: Connection, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(30_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    try {
      const response = await (connection.fetch ?? fetch)(BUILDER_V2_RUNTIME + path, {
        method, redirect: "error", signal: deadline,
        headers: { authorization: "Bearer " + connection.tenant.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) {
        const value = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        const code = value?.error?.code;
        throw new CamelRunError(response.status, `${method} ${path}: HTTP ${response.status} ${code ?? ""}`.trim(), code);
      }
      if (response.status === 204) return undefined as T;
      return await response.json() as T;
    } catch (error) {
      signal?.throwIfAborted();
      const transient = timeout.aborted || error instanceof TypeError || error instanceof CamelRunError && error.status >= 500;
      if (method !== "GET" || attempt === 1 || !transient) throw error;
    }
  }
}

export async function guardTenant(tenant: BuilderV2Tenant, { expectedName = "camel-bots-eval", fetch }: {
  expectedName?: string; fetch?: typeof globalThis.fetch;
} = {}) {
  const me = await request<{ name: string; tenantId: string; balanceUsd?: number }>({ tenant, fetch }, "GET", "/me");
  if (me.name === "camel-bots" || me.name !== expectedName || me.tenantId !== tenant.tenantId) {
    throw new Error(`Refusing tenant: the eval requires the ${expectedName} tenant and its matching tenantId. Production is always refused.`);
  }
  return me;
}

type AgentState = { id: string; model: string; repoId: string | null; definition?: string | null; status?: string; updatedAt?: number };
export const agentState = (connection: Connection, id: string) => request<AgentState>(connection, "GET", agentPath(id));
export const changeModel = (connection: Connection, id: string, model: string, expectedModel: string) =>
  request(connection, "PATCH", agentPath(id) + "/model", { model, expectedModel });

async function waitForRun(options: SettleOptions, waitForCreation: boolean, skipLookup?: () => Promise<boolean>) {
  const { owner, tenant, agentId, key, deadline, answers } = options;
  const client = new BuilderV2({ ...tenant, owner, agentId }, options.fetch, undefined, options.approvals);
  const path = agentPath(agentId) + "/runs/";
  let lookup = encodeURIComponent(key) + "?by=idempotency-key";
  const followed = new Set<string>();
  const log: InputLog[] = [];
  const answered = new Set<string>();
  let run: Run | null = null;
  const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  let timedOut = true;
  while (Date.now() < deadline) {
    if (!run && await skipLookup?.()) { timedOut = false; break; }
    try {
      run = await request<Run>(options, "GET", path + lookup, undefined, signal);
      if (run.batchedInto) {
        if (followed.has(run.batchedInto)) throw new Error("Cycle in camelRun batchedInto");
        followed.add(run.batchedInto);
        lookup = encodeURIComponent(run.batchedInto);
        continue;
      }
      if (["completed", "failed", "cancelled"].includes(run.status)) {
        timedOut = false;
        break;
      }
      if (run.status === "input_required") {
        for (const input of await client.pendingInputs(signal)) {
          if (input.requestId !== (run.idempotencyKey ?? run.id) || answered.has(input.id)) continue;
          const tool = (input.detail.tool ?? "").replace(/^.*__/, "");
          const accept = input.kind === "approval" && answers?.tools?.includes(tool)
            || input.kind === "url" && await answers?.url?.(input);
          const action = accept ? "accept" : input.kind === "question" ? "cancel" : "decline";
          try {
            await client.answer(input.id, { action }, signal);
          } catch (error) {
            // Finishing a setup page can accept its own URL input before the harness answers.
            if (!(input.kind === "url" && accept && error instanceof CamelRunError && error.code === "input_already_resolved")) throw error;
          }
          answered.add(input.id);
          log.push({ kind: input.kind, tool, url: input.detail.url ?? null, message: input.message, action });
        }
      }
    } catch (error) {
      if (signal.aborted) break;
      if (!(waitForCreation && !run && error instanceof CamelRunError && error.status === 404 && error.code === "run_not_found")) throw error;
    }
    await pause(Math.min(1_000, Math.max(0, deadline - Date.now())));
  }
  const record = run ? v2RecordFromRun(run, key) : null;
  return { run, runId: run?.id ?? null, record, inputs: log.length, log, timedOut,
    ...(record?.stopped === "spend_limit" ? { stopped: "spend_limit" as const } : {}) };
}

async function settleAgent(options: SettleOptions, waitForCreation: boolean) {
  const result = await waitForRun(options, waitForCreation);
  if (result.timedOut && (result.run || !waitForCreation)) await request(options, "POST", agentPath(options.agentId) + "/abort", {});
  return result;
}
export const settle = (options: SettleOptions) => settleAgent(options, false);
export const settleWhenThere = (options: SettleOptions) => settleAgent(options, true);

export type BriefRow = { id: string; bot: string; agent: string; request: string; notice: string };
export type BriefState = {
  state: "pending" | "sent" | "ended" | "delivered" | "undelivered"; status: string;
  v2_run_id: string | null; reason: string | null; created_at: Date; ended_at: Date | null;
};
function sumUsage(rows: Array<Partial<Usage> | undefined>): Usage {
  return rows.reduce<Usage>((sum, usage) => ({
    inputTokens: sum.inputTokens + (usage?.inputTokens ?? 0), outputTokens: sum.outputTokens + (usage?.outputTokens ?? 0),
    costUsd: sum.costUsd + (usage?.costUsd ?? 0), vmMs: sum.vmMs + (usage?.vmMs ?? 0),
    ...(sum.cacheReadTokens !== undefined || usage?.cacheReadTokens !== undefined
      ? { cacheReadTokens: (sum.cacheReadTokens ?? 0) + (usage?.cacheReadTokens ?? 0) } : {}),
  }), { inputTokens: 0, outputTokens: 0, costUsd: 0, vmMs: 0 });
}

/**
 * Whether a brief that ended without a run was refused for credits. give() stores the person's day-used message
 * (Builder.dayUsed: builderFreeUsed with paid credits, else dailyBuilderLimit) for local and camelRun refusals alike,
 * so this matches production's own first sentence, from its functions rather than a copy of their words.
 */
let dayUsedLines: Promise<string[]> | undefined;
async function isBudgetRefusal(reason: string | null) {
  if (!reason) return false;
  dayUsedLines ??= import("../src/api/builder.ts").then(({ builderFreeUsed, dailyBuilderLimit }) =>
    [builderFreeUsed(), dailyBuilderLimit(0)].map(text => text.split(/(?<=\.) /)[0]!));
  return (await dayUsedLines).some(line => reason.includes(line)) || /\b(?:insufficient_credits|spend_limit_exceeded|run_spend_limit_exceeded)\b/.test(reason);
}

export async function followTurn(options: Connection & {
  builderAgent: string; owner: string; clientId: string; deadline: number; answers?: Answers;
  briefsFor: (runIds: string[]) => Promise<BriefRow[]>;
  briefState: (id: string) => Promise<BriefState>;
  openManagers: () => Promise<string[]>;
  /** Stops this turn's open briefs as the person does (BotManagers.stop): pending ones end, sent ones are undone. Returns errors. */
  stopOpenBriefs: () => Promise<string[]>;
}) {
  const { builderAgent, clientId, briefsFor } = options;
  const started = Date.now();
  const first = await waitForRun({ ...options, agentId: builderAgent, key: clientId }, false);
  const firstReplySeconds = (Date.now() - started) / 1000;
  const runs: Run[] = first.run ? [first.run] : [];
  const seenBuilders = new Set(runs.map(run => run.id));
  const seenBriefs = new Set<string>();
  const managerUsage = new Map<string, Usage>();
  const briefs: Array<{
    brief: string; bot: string; manager: string; runId: string | null; requestKey: string; state: string; status: string; briefState: BriefState["state"]; reason: string | null;
    seconds: number; waitedFromSeconds: number; costUsd: number; usage: Usage | null; error: Run["error"];
    stopped?: "spend_limit"; startedAt?: number; endedAt?: number;
  }> = [];
  const inputLog = [...first.log];
  let { timedOut, stopped } = first;
  let frontier = [...seenBuilders];
  while (!timedOut && frontier.length) {
    const rows = await briefsFor(frontier);
    frontier = [];
    for (const brief of rows) {
      if (seenBriefs.has(brief.id)) continue;
      seenBriefs.add(brief.id);
      const handedAt = Date.now();
      const manager = await waitForRun({ ...options, agentId: brief.agent, key: brief.request }, true, async () => {
        const row = await options.briefState(brief.id);
        return !row.v2_run_id && row.state !== "pending" && row.state !== "sent";
      });
      const run = manager.run;
      if (run) managerUsage.set(run.id, run.usage);
      inputLog.push(...manager.log);

      // Delivery can fail after the manager ends, while its notice is still missing.
      const answer = manager.timedOut ? null : await waitForRun({ ...options, agentId: builderAgent, key: brief.notice }, true,
        async () => (await options.briefState(brief.id)).state === "undelivered");
      const row = await options.briefState(brief.id);
      const { reason } = row;
      const budgetRefusal = !run && row.status === "failed" && await isBudgetRefusal(reason);
      const managerStop = budgetRefusal ? "spend_limit" : manager.stopped;
      const seconds = row.ended_at ? (row.ended_at.getTime() - row.created_at.getTime()) / 1000
        : run?.endedAt != null ? (run.endedAt - run.startedAt) / 1000 : (Date.now() - row.created_at.getTime()) / 1000;
      briefs.push({
        brief: brief.id, bot: brief.bot, manager: brief.agent, runId: manager.runId, requestKey: brief.request,
        state: manager.record?.state ?? row.state, status: run?.status ?? row.status, briefState: row.state, reason,
        seconds, waitedFromSeconds: (handedAt - started) / 1000, costUsd: run?.usage?.costUsd ?? 0, usage: run?.usage ?? null,
        error: run?.error ?? (!run && reason ? { code: managerStop ?? row.status, message: reason } : null),
        stopped: managerStop, startedAt: run?.startedAt, endedAt: run?.endedAt,
      });
      stopped ??= managerStop;
      if (!answer) { timedOut = true; break; }
      inputLog.push(...answer.log);
      stopped ??= answer.stopped;
      // Queued notices can batch. Count the primary run and visit its briefs once.
      if (answer.run && !seenBuilders.has(answer.run.id)) {
        runs.push(answer.run);
        seenBuilders.add(answer.run.id);
        frontier.push(answer.run.id);
      }
      if (answer.timedOut) { timedOut = true; break; }
    }
  }
  const abortErrors: string[] = [];
  if (timedOut) {
    const abort = async (id: string) => {
      try { await request(options, "POST", agentPath(id) + "/abort", {}); }
      catch (error) { abortErrors.push(`${id}: ${error}`); }
    };
    // Stop new handoffs first. The builder may have sent briefs we never got to visit.
    await abort(builderAgent);
    const managers = new Set(await options.openManagers());
    // Aborting a manager cancels only its run: a pending brief has none, and production would dispatch it next.
    // Stopping each brief ends the pending ones and undoes the sent one, so no manager run starts after the deadline.
    abortErrors.push(...await options.stopOpenBriefs());
    await Promise.all([...managers].map(abort));
  }
  const builderUsage = sumUsage(runs.map(run => run.usage));
  const managers = sumUsage([...managerUsage.values()]);
  const usage = sumUsage([builderUsage, managers]);
  return { runs, briefs, replies: runs.map(run => run.text), inputs: inputLog.length, inputLog, timedOut, stopped, ...(abortErrors.length ? { abortErrors } : {}),
    firstReplySeconds, costUsd: builderUsage.costUsd, managersCostUsd: managers.costUsd, totalCostUsd: usage.costUsd, builderUsage, usage };
}

export async function runFollowups(timedOut: boolean, prompts: readonly string[], send: (text: string) => Promise<{ timedOut: boolean }>,
  switchModel?: () => Promise<unknown>): Promise<string | undefined> {
  if (timedOut) return "Previous turn timed out.";
  if (prompts.length) await switchModel?.();
  for (const text of prompts) {
    if (timedOut) return "Previous turn timed out.";
    timedOut = (await send(text)).timedOut;
  }
}

export async function historySince({ tenant, agentId, owner, since, fetch }: Agent & { since: number }) {
  const client = new BuilderV2({ ...tenant, agentId, owner }, fetch);
  const pages: Awaited<ReturnType<BuilderV2["history"]>>["entries"][] = [];
  let before = "latest";
  for (;;) {
    const page = await client.history(before, 200);
    const recent = page.entries.filter(entry => entry.message.timestamp >= since);
    pages.push(recent);
    if (page.next == null || recent.length < page.entries.length) break;
    before = String(page.next);
  }
  return pages.reverse().flat();
}

function historyStats(messages: any[]) {
  let toolCalls = 0, responses = 0;
  const trail: any[] = [];
  const toolNames: Record<string, number> = {};
  // read_guide and read_sdk_reference calls (an MCP tool's name may carry its server's prefix: bot__read_guide).
  const reads = { guide: 0, topics: [] as string[], sdkReference: 0 };
  // Each check's (or save's) warnings, whole: the draft lint adds its own to check's.
  const checkWarnings: string[] = [];
  // web_search and web_fetch: each call's arguments and its whole result, to read for injected instructions.
  const web: Array<{ call: string; args: string; result?: string }> = [];
  for (const entry of messages) {
    const message = entry.message ?? entry;
    if (message.role === "toolResult" && /(^|__)(check|save)$/.test(message.toolName ?? "")) {
      const text = (message.content ?? []).map((c: any) => c.text ?? "").join("");
      try { checkWarnings.push(...((JSON.parse(text).warnings ?? []) as unknown[]).map(String)); } catch { /* not JSON: an error */ }
    }
    if (message.role === "toolResult" && /^web_(search|fetch)$/.test(message.toolName ?? "")) {
      const open = [...web].reverse().find(entry => entry.call === message.toolName && entry.result === undefined);
      if (open) open.result = (message.content ?? []).map((c: any) => c.text ?? "").join(" ").slice(0, 20_000);
    }
    if (message.role === "toolResult") { trail.push({ result: message.toolName, isError: !!message.isError, text: (message.content ?? []).map((c: any) => c.text ?? "").join(" ").slice(0, 400) }); continue; }
    if (message.role !== "assistant") continue;
    for (const block of message.content ?? []) if (block.type === "toolCall") trail.push({ call: block.name, args: JSON.stringify(block.arguments ?? {}).slice(0, 300) });
    else if (block.type === "text" && block.text) trail.push({ text: String(block.text).slice(0, 300) });
    responses++;
    for (const block of message.content ?? []) if (block.type === "toolCall") {
      toolCalls++; toolNames[block.name] = (toolNames[block.name] ?? 0) + 1;
      if (/(^|__)read_guide$/.test(block.name)) { reads.guide++; reads.topics.push(String(block.arguments?.topic ?? "")); }
      if (/(^|__)read_sdk_reference$/.test(block.name)) reads.sdkReference++;
      if (/^web_(search|fetch)$/.test(block.name)) web.push({ call: block.name, args: JSON.stringify(block.arguments ?? {}) });
    }
  }
  return { facts: factsOf(messages), activityReads: activityReads(reads), responses, toolCalls, toolNames, reads, checkWarnings, web,
    trail: trail.length > 120 ? [...trail.slice(0, 60), { skipped: trail.length - 120 }, ...trail.slice(-60)] : trail };
}

export async function turnHistory({ followed, since, ...agent }: Agent & { since: number; followed: Awaited<ReturnType<typeof followTurn>> }) {
  // History and the initial run use the runtime clock, including when the node clock differs.
  since = followed.runs[0]?.startedAt ?? since;
  const history = await historySince({ ...agent, since });
  type Entries = typeof history;
  const byBrief = new Map<typeof followed.briefs[number], Entries>();
  const managers: Entries = [];
  for (const agentId of new Set(followed.briefs.filter(brief => brief.runId).map(brief => brief.manager))) {
    const entries = await historySince({ ...agent, agentId, since });
    const groups = new Map<string, Entries>();
    for (const brief of followed.briefs.filter(b => b.manager === agentId && b.runId)) {
      const group: Entries = [];
      groups.set(brief.requestKey, group);
      byBrief.set(brief, group);
    }
    // BuilderV2.history gives each native user prompt its run's idempotency key.
    let group: Entries | undefined;
    for (const entry of entries) {
      const { message } = entry;
      if (message.role === "user") group = "requestId" in message && typeof message.requestId === "string" ? groups.get(message.requestId) : undefined;
      if (group) { group.push(entry); managers.push(entry); }
    }
  }
  const briefs = followed.briefs.map(brief => ({
    ...brief, stats: { ...historyStats(byBrief.get(brief) ?? []), usage: brief.usage },
  }));
  const builder = historyStats(history);
  const combined = historyStats([...history, ...managers].sort((a, b) => a.message.timestamp - b.message.timestamp));
  // `messages`: camel-builder's own history since the turn began, in v1's shape, for a task's own reads of it.
  return { briefs, facts: combined.facts, messages: history.map(entry => entry.message), stats: { ...builder, usage: followed.builderUsage,
    checkWarnings: combined.checkWarnings, activityReads: combined.activityReads } };
}

type Resource = "agents" | "repos" | "definitions";
export type CleanupIds = { agents: string[]; repos: string[] };
type CleanupResult = { deleted: Record<Resource, number>; failed: string[] };
type Listed = { id?: string; repoId?: string; name?: string; key?: string; slug?: string; definition?: string;
  createdAt?: number; updatedAt?: number; running?: boolean };

// Load the production key functions lazily. Importing builder.ts also loads app feature flags.
async function hostKeys(publicUrl: string) {
  const { definitionKey, draftKey } = await import("../src/api/builder.ts");
  const { managerDefinitionKey } = await import("../src/api/bot-managers.ts");
  const tag = /^bot-([0-9a-f]{8})-/.exec(draftKey(publicUrl, "0"))?.[1];
  if (!tag) throw new Error("Cleanup requires a host-scoped eval URL");
  const definitions = [definitionKey(publicUrl), managerDefinitionKey(publicUrl)];
  return { tag, definitions };
}

async function list(connection: Connection, kind: Resource) {
  const page = await request<Record<Resource, Listed[]>>(connection, "GET", "/" + kind);
  if (!Array.isArray(page[kind])) throw new Error(`Missing ${kind} in camelRun list`);
  return page[kind];
}

function matchesEval(kind: Resource, row: Listed, host?: Awaited<ReturnType<typeof hostKeys>>) {
  if (kind === "definitions") {
    const slug = row.slug ?? "";
    const tag = /^cb-[\w-]+-([0-9a-f]{8})$/.exec(slug)?.[1];
    if (tag) return !host || tag === host.tag;
    return host ? host.definitions.includes(slug) : /^camel-(?:builder|bot-manager)-[\w-]+$/.test(slug);
  }
  const key = row.key ?? row.name ?? "";
  const tag = /^(?:camel-builder|bot-manager|bot)-([0-9a-f]{8})-[\w-]+$/.exec(key)?.[1];
  if (tag) return !host || tag === host.tag;
  // Bot agents hash the environment into the last 32 digits, so their keys cannot identify a host.
  return !host && kind === "agents" && /^cb-[\w-]+-[0-9a-f]{32}$/.test(key);
}

type SweepOptions = { before: number; dryRun: boolean; log?: (line: string) => void };
async function clean(options: Connection & { publicUrl?: string; ids?: CleanupIds }, sweep?: SweepOptions) {
  const keys = options.publicUrl ? await hostKeys(options.publicUrl) : undefined;
  const result: CleanupResult = { deleted: { agents: 0, repos: 0, definitions: 0 }, failed: [] };
  const candidates = { repos: new Set(options.ids?.repos), definitions: new Set(options.ids ? keys?.definitions : []) };
  const keep = { repos: new Set<string>(), definitions: new Set<string>() };
  const before = sweep?.before ?? Infinity;
  const remove = async (kind: Resource, id: string) => {
    if (sweep?.dryRun) {
      sweep.log?.(`Would delete ${kind}/${id}`);
      result.deleted[kind]++;
      return;
    }
    try {
      await request(options, "DELETE", "/" + kind + "/" + encodeURIComponent(id));
      result.deleted[kind]++;
    } catch (error) {
      if (error instanceof CamelRunError && error.status === 404) return;
      result.failed.push(String(error));
    }
  };
  // The schema owns bot and preview agents whose keys do not expose the host. Gather every
  // agent's workspace before deleting it, and finish the agent pass before touching dependencies.
  const attempted = new Set<string>();
  let agents = new Set(options.ids?.agents);
  let complete = false;
  for (;;) {
    let rows: Listed[] = [];
    try {
      rows = await list(options, "agents");
      complete = rows.length < 200;
      for (const row of rows) {
        if (!row.id) throw new Error("Missing id in agents list");
        const recent = before !== Infinity && (row.running || (row.updatedAt ?? Infinity) > before);
        if (matchesEval("agents", row, keys)) {
          if (recent) sweep?.log?.(`Keeping agents/${row.id} (running, recently updated, or missing an update time)`);
          else agents.add(row.id);
        }
        if (!agents.has(row.id)) {
          if (row.repoId) keep.repos.add(row.repoId);
          if (row.definition) keep.definitions.add(row.definition);
        }
      }
    } catch (error) { result.failed.push(String(error)); }

    const previous = result.deleted.agents;
    for (const id of agents) {
      if (attempted.has(id)) continue;
      attempted.add(id);
      try {
        const state = await agentState(options, id);
        if (before !== Infinity && (state.status === "running" || (state.updatedAt ?? 0) > before)) {
          sweep?.log?.(`Keeping agents/${id} (running or updated after the cutoff)`);
          if (state.repoId) keep.repos.add(state.repoId);
          if (state.definition) keep.definitions.add(state.definition);
          continue;
        }
        if (state.repoId) candidates.repos.add(state.repoId);
        await remove("agents", id);
      } catch (error) {
        if (!(error instanceof CamelRunError && error.status === 404)) result.failed.push(String(error));
      }
    }
    if (rows.length < 200) break;
    // The worker lists the most recent 200 agents without a continuation token.
    if (before !== Infinity || sweep?.dryRun || result.deleted.agents === previous || result.failed.length) {
      result.failed.push("The runtime's 200-agent list is full. Unseen agents may reference repos and definitions.");
      break;
    }
    agents = new Set();
  }
  const canRemoveDependencies = complete && !result.failed.length;
  for (const kind of ["repos", "definitions"] as const) {
    try {
      for (const row of await list(options, kind)) {
        const id = kind === "repos" ? row.repoId : row.slug;
        if (!id) throw new Error(`Missing id in ${kind} list`);
        if ((row.updatedAt ?? row.createdAt ?? Infinity) > before) keep[kind].add(id);
        else if (matchesEval(kind, row, keys)) candidates[kind].add(id);
      }
    } catch (error) { result.failed.push(String(error)); continue; }
    for (const id of candidates[kind]) {
      if (!canRemoveDependencies) result.failed.push(`Left ${kind}/${id} because the agent pass was incomplete.`);
      else if (keep[kind].has(id)) sweep?.log?.(`Keeping ${kind}/${id} (in use or newer than the cutoff)`);
      else await remove(kind, id);
    }
  }
  return result;
}

export async function cleanupRun(options: Connection & { expectedName?: string; publicUrl: string; ids: CleanupIds }) {
  await guardTenant(options.tenant, options);
  return clean(options);
}

function checkSweepScope(host: string | undefined, hours: number | undefined, yes?: boolean) {
  if (yes && !host && hours === undefined) throw new Error("sweep --yes requires --host or --older-than");
  if (hours !== undefined && !(Number.isFinite(hours) && hours >= 0)) throw new Error("--older-than needs a nonnegative number of hours");
}

export async function sweepTenant(options: Connection & { expectedName?: string; publicUrl?: string; olderThanHours?: number; yes?: boolean; log?: (line: string) => void }) {
  const hours = options.olderThanHours;
  checkSweepScope(options.publicUrl, hours, options.yes);
  await guardTenant(options.tenant, options);
  return clean(options, { dryRun: !options.yes, before: hours === undefined ? Infinity : Date.now() - hours * 3_600_000, log: options.log });
}

async function sweepCli(args: string[]) {
  let host: string | undefined, hours: number | undefined, yes = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--yes") yes = true;
    else if (args[i] === "--host" && args[i + 1] && !args[i + 1].startsWith("--")) host = args[++i];
    else if (args[i] === "--older-than" && args[i + 1]) {
      hours = Number(args[++i]);
    } else throw new Error("Usage: builder-eval-v2.ts sweep [--host <host>] [--older-than <hours>] [--yes]");
  }
  checkSweepScope(host, hours, yes);
  const publicUrl = host ? new URL(host.includes("://") ? host : "https://" + host).origin : undefined;
  const tenant = await loadEvalTenant();
  const { deleted, failed } = await sweepTenant({ tenant, expectedName: process.env.EVAL_TENANT, publicUrl, olderThanHours: hours, yes, log: console.log });
  console.log(JSON.stringify({ publicUrl, [yes ? "deleted" : "wouldDelete"]: deleted, failed }));
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "sweep") throw new Error("Expected sweep [--host <host>] [--older-than <hours>] [--yes]");
  await sweepCli(process.argv.slice(3));
}
