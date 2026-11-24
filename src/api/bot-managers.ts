import { createHash, randomBytes } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import type { Agents, DefinitionInput } from "@camelai/run";
import { transaction, type Db, type Sql } from "../db.ts";
import { BUILDER_BUCKET, type EndUserCredits } from "../app/credits.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_RUNTIME, MANAGER_V2_COMPACT_THRESHOLD_TOKENS, v2RecordFromRun, type BuilderV2Tenant, type V2Run } from "../app/builder-v2.ts";
import { CamelRunError, DATA_POLICY, type RequestRecord } from "../app/camelrun.ts";
import { LEAD_BLOCK } from "../shared/lead-block.ts";
import { MANAGER_BLOCK, managerAnswerBlock } from "../shared/manager-answer.ts";
import { mountDraft } from "./drafts.ts";
import { guideDoc, leanManagerV2Core, withoutTemplates } from "./guides.ts";
import { CODE_SKILL_SLUGS } from "./skills.ts";
import type { BotWorkers, OperatorCall } from "./bot-workers.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections } from "./worker-shapes.ts";
import { botAccess } from "./sharing.ts";

/**
 * Bots' v2 manager agents: every bot has one dedicated CamelRun v2 agent (`bot-manager-<bot>`, stored in
 * `bot_managers.v2_agent`), provisioned from a shared v2 definition (`PUT /v2/definitions/:slug`) and bound directly
 * to the bot's CamelFS repository (`app_bots.repo_id`).
 *
 * Because its CamelFS repo is mounted natively at `/workspace`, the manager uses CamelRun v2's built-in `files` tools
 * (`read_file`, `edit_file`, `write_file`, `delete_file`, `grep`, `list_files`) directly on relative paths (`bot.ts`,
 * `NOTES.md`, `lib/...`, `ui/...`), plus the manager MCP tool server (`/builder/mcp/v2/manager`) for `check`, `save`,
 * `preview*`, `use_template`, `logs`, `failures`, `versions`, etc.
 *
 * Every person working on the bot keeps their own `camel-builder` v2 chat; for code changes their builder sends an
 * async brief via `work_on_bot`. `BotManagers` dispatches one brief per bot at a time with `whileRunning: "queue"`,
 * enforces `LocalEndUserCredits` (`spendLimitUsd` + `trackV2Run` / `settleV2Run`), and delivers `<bot-manager>`
 * notices back to the requester's builder when each brief settles.
 */

const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

/** A bot's manager agent's key in CamelRun v2: `bot-manager-<bot>` in production, hashed-host scoped elsewhere. */
export function managerKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-manager-${bot}` : `bot-manager-${envPart(publicUrl)}-${bot}`;
}

/** The manager agents' v2 definition slug, one per environment. */
export function managerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-manager";
  return `camel-bot-manager-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

/** Legacy audience helper retained for compatibility. */
export function managerAudience(tenant: string, publicUrl: string): string {
  return `urn:camelrun:${tenant}:${managerDefinitionKey(publicUrl)}`;
}

const MANAGER_V2_SKILLS_NOTE =
  "For exact SDK types (`references/sdk.d.ts`) and Discord, Pages, SQL, Voice, AI, and integration guides, use your attached `<skills>` via `read_skill` and `search_skills`.";

const MANAGER_V2_PREAMBLE = [
  "Your bot's source repository (CamelFS) is mounted directly in your workspace.",
  "Use your built-in file tools (`read_file` with `offset`/`limit` or bounded `start_line`/`end_line`, `edit_file`, `write_file`, `delete_file`, `grep`, `list_files`) with relative paths like `bot.ts`, `NOTES.md`, `lib/...`, and `ui/...` (never prefix with `/bot/`), plus Git builtins (`repo_checkpoint`, `repo_restore`, `repo_history`, `repo_diff`) to checkpoint before risky edits, inspect diffs, or revert broken changes.",
  "Every edit commits directly to the bot's repository HEAD. `check`, `preview`, `preview_ui`, `preview_data`, and `save` all operate directly on HEAD.",
  "Run `check` (or `save` to validate and record HEAD) and `preview` before finishing a brief, and return the structured JSON answer.",
].join(" ");

/** What a manager agent is told: docs/bot-manager.md, then camel-builder's sections a worker has too, then docs/bot-authoring.md. */
export const MANAGER_INSTRUCTIONS = [
  guideDoc("bot-manager.md"),
  guideSections(guideDoc("bot-worker.md"), ["How you work"]),
  guideSections(guideDoc("builder.md"), WORKER_SECTIONS),
  guideDoc("bot-authoring.md"),
].join("\n");

export const managerInstructions = (templates = true) => templates ? MANAGER_INSTRUCTIONS : withoutTemplates(MANAGER_INSTRUCTIONS);

/**
 * Manager instructions for CamelRun v2: when `useSkills` is true, use only the lean core
 * (`docs/bot-manager.md` + essential safety/workflow rules from `docs/builder-lean.md`) since all 12 code
 * skills (`CODE_SKILL_SLUGS`) are attached directly; when `useSkills` is false, keep the full legacy guide.
 */
export const managerV2Instructions = (templates = true, useSkills = true) =>
  useSkills
    ? `${MANAGER_V2_PREAMBLE} ${MANAGER_V2_SKILLS_NOTE}\n\n${leanManagerV2Core(templates)}`
    : `${MANAGER_V2_PREAMBLE}\n\n${managerInstructions(templates)}`;

/** What a manager agent answers each brief with: a worker's answer, and its objective. */
export const MANAGER_OUTPUT = {
  ...WORKER_OUTPUT,
  properties: {
    ...WORKER_OUTPUT.properties,
    objective: { type: "string", description: "One line: what you are working toward on this bot now" },
  },
  required: [...WORKER_OUTPUT.required, "objective"],
};

/** A manager agent's runs' limits: its context, as camel-builder's, and a run's time. */
export const MANAGER_LIMITS = Object.freeze({ contextTokens: 250_000, maxSeconds: 900 });
/** Explicit step limit for CamelRun v2 manager runs (`POST /v2/agents/:id/runs`). */
export const MANAGER_V2_MAX_STEPS = 80;
/** Output token threshold above which an empty completed manager run indicates reasoning-loop exhaustion. */
export const MANAGER_REASONING_EXHAUSTION_TOKENS = 100_000;

/**
 * The person's own words in a message camel-builder got (a run's prompt): without the blocks camel-bots put before
 * them. Null for a manager agent's answer, or a message with no words of theirs.
 */
export function personWords(prompt: string | undefined): string | null {
  if (!prompt || prompt.startsWith(`<${MANAGER_BLOCK}>`)) return null;
  let rest = prompt;
  for (let found = LEAD_BLOCK.exec(rest); found; found = LEAD_BLOCK.exec(rest)) rest = rest.slice(found[0].length);
  rest = rest.trim();
  return rest ? rest.slice(0, 8_000) : null;
}

/** The brief as the manager agent gets it: which bot, who asked (their role), their words, then camel-builder's brief. */
export function managerBrief(input: { bot: string; person: { id: string; name: string }; owner: boolean; words: string | null; task: string }): string {
  return [
    `Your bot: ${input.bot} (pass bot: "${input.bot}").`,
    `From ${input.person.name} (Discord user ${input.person.id}, ${input.owner ? "the bot's owner" : "a collaborator on it"}), through their camel-builder.`,
    ...(input.words ? [`Their words:\n${input.words}`] : []),
    `camel-builder's brief:\n${input.task}`,
  ].join("\n\n");
}

/** Legacy helper kept for compatibility with callers/tests. */
export const unknownEndUser = (error: unknown) => {
  const { status, code, refusal } = error as { status?: number; code?: string; refusal?: string };
  return status === 404 && code === "NOT_FOUND" && refusal === "Unknown end user";
};

export type BriefStatus = "queued" | "running" | "done" | "failed" | "asked_back" | "stopped";

/** What a settled run of a manager agent answered: its output, or how it ended without one. */
export function answerOf(record: RequestRecord): {
  status: Exclude<BriefStatus, "queued" | "running">;
  answer: Record<string, unknown>;
  costUsd: number;
  errorCode: string | null;
  outputTokens: number | null;
} {
  const result = record.outcome?.result;
  const usage = result?.usage;
  const costUsd = Number(usage?.costUsd ?? 0) + Number(usage?.subagentCostUsd ?? 0) + Number(usage?.imageCostUsd ?? 0);
  const outputTokens = typeof usage?.outputTokens === "number" && Number.isFinite(usage.outputTokens) ? usage.outputTokens : null;
  const stopped = result?.stopped ?? record.stopped;
  if (result?.code === "aborted" || result?.code === "cancelled" || stopped === "aborted" || stopped === "cancelled") {
    return { status: "stopped", answer: { status: "stopped" }, costUsd, errorCode: result?.code ?? stopped ?? "stopped", outputTokens };
  }
  if (result?.code === "turn_limit" || stopped === "turn_limit") {
    const error = "The manager reached its step/turn limit before finishing. Its HEAD workspace edits are preserved; send a short continuation brief to finish checking and saving.";
    return {
      status: "failed",
      answer: { status: "failed", errorCode: "turn_limit", error, ...(typeof result?.reply === "string" && result.reply ? { reply: result.reply.slice(0, 1_500) } : {}) },
      costUsd,
      errorCode: "turn_limit",
      outputTokens,
    };
  }
  const output = result?.output as Record<string, unknown> | undefined;
  const hasReply = typeof result?.reply === "string" && result.reply.trim().length > 0;
  if (record.status === "completed" && output == null && !hasReply && !record.outcome?.error && !result?.error && !stopped) {
    const exhausted = outputTokens === null || outputTokens >= MANAGER_REASONING_EXHAUSTION_TOKENS;
    const errorCode = exhausted ? "empty_reasoning_exhausted" : "empty_output";
    const error = exhausted
      ? "The manager exhausted its reasoning/output token budget without returning a final answer. Its HEAD workspace edits are preserved; send a tighter, narrower brief to finish checking and saving."
      : "The manager ended without returning a structured answer. Its HEAD workspace edits are preserved; send a tighter, narrower brief to finish checking and saving.";
    return { status: "failed", answer: { status: "failed", errorCode, error }, costUsd, errorCode, outputTokens };
  }
  if (output && typeof output === "object" && !Array.isArray(output) && !record.outcome?.error && !result?.error && record.status !== "failed") {
    if (typeof output.summary !== "string" || typeof output.saved !== "boolean" ||
        !["passed", "failed", "not_run"].includes(String(output.checks)) || !Array.isArray(output.questions) ||
        output.questions.some(question => typeof question !== "string")) {
      return { status: "failed", answer: { status: "failed", error: "The manager ended without a valid task result. Its repository changes are preserved; the task may be incomplete." }, costUsd, errorCode: "invalid_output", outputTokens };
    }
    if (output.saved === false && output.checks === "not_run" && Array.isArray(output.questions) && !output.questions.length &&
        (typeof output.summary !== "string" || /^(?:placeholder|x|todo|tbd)?[.!\s]*$/i.test(output.summary.trim()))) {
      return { status: "failed", answer: { ...output, status: "failed", error: "The manager returned a placeholder without building or checking anything. The task is incomplete; ask it to finish the work." }, costUsd, errorCode: "placeholder_output", outputTokens };
    }
    const asked = Array.isArray(output.questions) && output.questions.length > 0;
    return { status: asked ? "asked_back" : output.checks === "failed" ? "failed" : "done", answer: { ...output, status: output.checks === "failed" ? "failed" : "completed" }, costUsd, errorCode: output.checks === "failed" ? "checks_failed" : null, outputTokens };
  }
  const error = String(result?.error ?? record.outcome?.error ?? record.error ?? (stopped ? `stopped: ${stopped}` : "it ended without an answer")).slice(0, 500);
  const errorCode = typeof result?.code === "string" && result.code ? result.code : stopped ?? null;
  return { status: "failed", answer: { status: "failed", ...(errorCode ? { errorCode } : {}), error, ...(typeof result?.reply === "string" && result.reply ? { reply: result.reply.slice(0, 1_500) } : {}) }, costUsd, errorCode, outputTokens };
}

export interface Brief { id: string; bot: string; agent: string; person: string; builderAgent: string; request: string; notice: string; state: string; status: BriefStatus; createdAt: Date }

export interface ManagerNotice {
  originalBuilder: string;
  owner: string;
  requestId: string;
  v2RunId?: string | null;
  body: (sql: Sql) => Promise<{ text: string; from: { id: string; name: string }; metadata: { brief: string } }>;
}

export interface ManagersConfig {
  db: Db;
  publicUrl: string;
  /** CamelRun v2 tenant credentials (uses BUILDER_V2_RUNTIME unless `v2Url` is set). */
  v2Tenant?: BuilderV2Tenant;
  /** Optional override base URL for CamelRun v2 (defaults to BUILDER_V2_RUNTIME). */
  v2Url?: string;
  /** Optional API key fallback when `v2Tenant` is omitted (e.g. unit tests). */
  v2ApiKey?: string;
  /** Custom fetch implementation for CamelRun v2 HTTP calls. */
  v2Fetch?: typeof globalThis.fetch;
  /** MCP server URL for v2 manager tools (defaults to `<publicUrl>/builder/mcp/v2/manager`). */
  managerToolsUrl?: string;
  /** Legacy v1 test-harness fields (used only when v2 credentials are absent). */
  agents?: Agents;
  toolsUrl?: string;
  tenantId?: () => Promise<string>;
  call?: OperatorCall;
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
  draft?: (bot: string) => Promise<{ id: string }>;
  /** Ensure the bot has a CamelFS repository and return its `repoId`. */
  ensureRepo: (bot: string) => Promise<string>;
  /** Read the current CamelFS HEAD commit SHA for `bot` (for recording brief `base_commit` / `end_commit`). */
  headCommit?: (bot: string) => Promise<string | null>;
  sendNotice: (notice: ManagerNotice) => Promise<void>;
  model?: string;
  templates?: boolean;
  /** Attach CamelRun v2 First-Class Skills (`CODE_SKILL_SLUGS`) to manager agents (default `true`). */
  useSkills?: boolean;
  /** What a person hears when their camel-builder day is used up (Builder.dayUsed). */
  dayUsed?: () => string;
  /** Legacy worker hold check (always false once v1 workers are gone). */
  workers?: Pick<BotWorkers, "holds">;
  /** Local Postgres end-user credits (enforced on every v2 manager run). */
  credits?: EndUserCredits;
  /** How long a follow waits on a brief in this process before the sweep takes over. */
  followMs?: number;
}

const CALL_MS = 15_000;
/** Runtime's 15 minute limit plus a minute to settle. Never free the writer until the run confirms completion. */
export const MANAGER_OVERDUE_MS = (MANAGER_LIMITS.maxSeconds + 60) * 1000;
export const MANAGER_STOP_REQUESTED = "Stopped by the person who sent this brief.";
export const MANAGER_TIMEOUT = "The manager exceeded its 15 minute run limit and was stopped. Its repository changes are preserved; the task may be incomplete.";
const DELIVER_FOR = "24 hours";
export const NEVER_TAKEN = Object.freeze({ resendMs: 30_000, resends: 3, error: "camelRun never took this brief, though it was sent several times. Send it again." });

const stoppedAnswer = (_why: "removed") => ({ status: "stopped", note: "They no longer work on this bot." });
const ACTIVITY_LIMIT = 50;

const rowBrief = (row: any): Brief => ({ id: row.id, bot: row.bot, agent: row.agent, person: row.person, builderAgent: row.builder_agent, request: row.request, notice: row.notice, state: row.state, status: row.status, createdAt: row.created_at });

export class BotManagers {
  readonly config: ManagersConfig;
  private definition?: Promise<string>;
  private readonly ensured = new Map<string, string>();
  private readonly following = new Set<string>();
  private sweepAfter: string | null = null;

  constructor(config: ManagersConfig) {
    this.config = config;
  }

  private get hasV2(): boolean {
    return Boolean(this.config.v2Tenant?.apiKey ?? this.config.v2ApiKey);
  }

  private get v2BaseUrl(): string {
    return (this.config.v2Url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, "");
  }

  private get v2ApiKey(): string {
    const key = this.config.v2Tenant?.apiKey ?? this.config.v2ApiKey;
    if (!key) throw new Error("CamelRun v2 credentials are required for BotManagers");
    return key;
  }

  private async v2Call<T>(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<T> {
    const fetcher = this.config.v2Fetch ?? fetch;
    const response = await fetcher(`${this.v2BaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.v2ApiKey}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const text = await response.text();
    let payload: any = null;
    try { payload = text ? JSON.parse(text) : null; } catch {}
    if (!response.ok) {
      const code = typeof payload?.error?.code === "string" ? payload.error.code
        : typeof payload?.code === "string" ? payload.code : undefined;
      const message = typeof payload?.error?.message === "string" ? payload.error.message
        : typeof payload?.error === "string" ? payload.error
        : typeof payload?.message === "string" ? payload.message
        : `CamelRun v2 answered ${response.status}`;
      throw new CamelRunError(response.status, message, code);
    }
    return payload as T;
  }

  /** Upsert the shared CamelRun v2 manager definition (`PUT /v2/definitions/:slug`) once per process. */
  definitionId(): Promise<string> {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const { publicUrl, model, thinking } = this.config;
    const slug = managerDefinitionKey(publicUrl);
    if (!this.hasV2 && this.config.agents && this.config.tenantId) {
      const toolsUrl = this.config.toolsUrl ?? new URL("/builder/mcp", publicUrl).toString();
      const body = {
        name: "camel-bot-manager",
        description: "A camel-bots bot's manager agent: writes its code from the briefs its people's camel-builders send it",
        systemPrompt: managerInstructions(this.config.templates !== false),
        fileTools: true,
        ...DATA_POLICY,
        ...(model ? { model } : {}),
        ...(thinking ? { thinkingLevel: thinking } : {}),
        runLimits: { ...MANAGER_LIMITS },
        mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" as const }, exposure: "direct" as const, audience: managerAudience(await this.config.tenantId(), publicUrl) }],
        applyOnUpdate: true,
      };
      return (await this.config.agents.runtime.upsertDefinition(slug, body as DefinitionInput)).id;
    }
    const toolsUrl = this.config.managerToolsUrl ?? new URL(BUILDER_V2_MANAGER_TOOLS_PATH, publicUrl).toString();
    const useSkills = this.config.useSkills !== false;
    await this.v2Call("PUT", `/definitions/${encodeURIComponent(slug)}`, {
      name: "camel-bot-manager",
      instructions: managerV2Instructions(this.config.templates !== false, useSkills),
      ...DATA_POLICY,
      ...(model ? { model } : {}),
      spendLimitUsd: 0,
      compactThresholdTokens: MANAGER_V2_COMPACT_THRESHOLD_TOKENS,
      builtins: ["files", "human", "web_search", "web_fetch"],
      ...(useSkills ? { skills: [...CODE_SKILL_SLUGS] } : {}),
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" }, audience: toolsUrl }],
    });
    return slug;
  }

  /** Clear cached manager provisioning state for `bot` (e.g. on error, deletion, or repo change). */
  invalidateEnsured(bot: string): void {
    const prefix = `${bot}:`;
    for (const key of this.ensured.keys()) {
      if (key.startsWith(prefix)) this.ensured.delete(key);
    }
  }

  /** The bot's v2 manager agent ID, or null before its first brief. */
  async agentOf(bot: string): Promise<string | null> {
    const { rows: [row] } = await this.config.db.query<{ agent: string | null }>(
      "select coalesce(v2_agent, agent) as agent from bot_managers where bot = $1", [bot]);
    return row?.agent ?? null;
  }

  /**
   * Provision or sync the bot's 1 CamelRun v2 manager agent (`PUT /v2/agents/:key`), referencing the shared v2
   * definition (`PUT /v2/definitions/:slug`) and bound directly to the bot's CamelFS `repoId`.
   */
  async ensure(owner: string, bot: string): Promise<string> {
    if (!this.hasV2 && this.config.agents) {
      const { session } = await this.config.agents.runtime.upsertAgent(managerKey(this.config.publicUrl, bot), {
        definition: await this.definitionId(), subject: owner, context: { builder: "manager", bot }, name: "bot-manager", bucket: BUILDER_BUCKET,
      });
      await this.config.db.query("insert into bot_managers (bot, agent) values ($1, $2) on conflict (bot) do update set agent = excluded.agent", [bot, session.id]);
      return session.id;
    }
    const definition = await this.definitionId();
    const cacheKey = `${bot}:${owner}:${definition}`;
    const cached = this.ensured.get(cacheKey);
    if (cached) return cached;
    try {
      const repoId = await this.config.ensureRepo(bot);
      const key = managerKey(this.config.publicUrl, bot);
      const made = await this.v2Call<{ id: string }>("PUT", `/agents/${encodeURIComponent(key)}`, {
        definition,
        repoId,
        toolIdentity: { subject: owner, context: { builder: "manager", bot } },
      });
      if (!made?.id) throw new Error("CamelRun v2 did not return a manager agent ID");
      await this.config.db.query(
        `insert into bot_managers (bot, agent, v2_agent) values ($1, $2, $2)
         on conflict (bot) do update set agent = excluded.agent, v2_agent = excluded.v2_agent`,
        [bot, made.id],
      );
      if (this.ensured.size >= 2_000) this.ensured.delete(this.ensured.keys().next().value!);
      this.ensured.set(cacheKey, made.id);
      return made.id;
    } catch (error) {
      this.invalidateEnsured(bot);
      throw error;
    }
  }

  /**
   * Send a brief to the bot's v2 manager agent: recorded (`manager_briefs`, pending), then dispatched immediately when
   * idle. Idempotent by `callKey`.
   */
  async send(input: {
    bot: { id: string; name: string }; owner: string; person: { id: string; name: string };
    builderAgent: string; builderRequest: string | null; task: string; words: string | null; callKey: string | null;
  }): Promise<{ brief: Brief; queuedBehind: number; again: boolean }> {
    const { db } = this.config;
    if (input.callKey) {
      const { rows: [known] } = await db.query("select * from manager_briefs where call_key = $1", [input.callKey]);
      if (known) return { brief: rowBrief(known), queuedBehind: 0, again: true };
    }
    const agent = await this.ensure(input.owner, input.bot.id);
    const id = `mb_${input.callKey ? createHash("sha256").update(input.callKey).digest("hex").slice(0, 32) : randomBytes(16).toString("hex")}`;
    const { rows: [ahead] } = await db.query("select count(*)::int as n from manager_briefs where bot = $1 and state in ('pending', 'sent')", [input.bot.id]);
    const prompt = managerBrief({ bot: input.bot.name, person: input.person, owner: input.person.id === input.owner, words: input.words, task: input.task });
    const { rows: [row] } = await db.query(`
      insert into manager_briefs (id, bot, agent, person, builder_agent, builder_request, call_key, request, notice, task, words, prompt)
      values ($1, $2, $3, $4, $5, $6, $7, $1, $1 || '_answer', $8, $9, $10)
      on conflict (id) do update set id = excluded.id returning *`,
      [id, input.bot.id, agent, input.person.id, input.builderAgent, input.builderRequest, input.callKey, input.task, input.words, prompt]);
    const brief = rowBrief(row);
    console.log(JSON.stringify({ type: "manager_brief_queued", brief: brief.id, bot: input.bot.id, agent, person: input.person.id, queuedBehind: ahead.n }));
    await this.dispatch(input.bot.id).catch(error => console.error(JSON.stringify({ type: "manager_dispatch_failed", bot: input.bot.id, error: (error as Error).message })));
    this.follow(brief.id);
    return { brief, queuedBehind: ahead.n, again: false };
  }

  private locked<T>(bot: string, work: (sql: Sql) => Promise<T>, wait = true): Promise<T | null> {
    return transaction(this.config.db, async sql => {
      const key = "hashtext('bot-manager:' || coalesce(current_schema(), '')), hashtext($1)";
      if (wait) await sql.query(`select pg_advisory_xact_lock(${key})`, [bot]);
      else if (!(await sql.query<{ got: boolean }>(`select pg_try_advisory_xact_lock(${key}) as got`, [bot])).rows[0]!.got) return null;
      return work(sql);
    });
  }

  private async allowed(sql: Sql | Db, bot: string, person: string): Promise<"ok" | "removed"> {
    return await botAccess(sql, person, bot) ? "ok" : "removed";
  }

  async dispatch(bot: string): Promise<void> {
    for (let turns = 0; turns < 50; turns++) {
      if (this.config.workers && await this.config.workers.holds(bot)) return;
      const claimed = await this.locked(bot, async sql => {
        if ((await sql.query("select 1 from manager_briefs where bot = $1 and state = 'sent'", [bot])).rowCount) return "busy" as const;
        const { rows: [next] } = await sql.query("select * from manager_briefs where bot = $1 and state = 'pending' order by created_at, id limit 1", [bot]);
        if (!next) return "idle" as const;
        const allowed = await this.allowed(sql, bot, next.person);
        if (allowed !== "ok") {
          await sql.query("update manager_briefs set state = 'ended', status = 'stopped', output = $2, ended_at = now() where id = $1 and state = 'pending'", [next.id, JSON.stringify(stoppedAnswer(allowed))]);
          return { kind: "ended" as const, id: next.id as string };
        }
        await sql.query("update manager_briefs set state = 'sent', sent_at = now() where id = $1 and state = 'pending'", [next.id]);
        return { kind: "claimed" as const, brief: next };
      }, false);
      if (claimed === null || claimed === "busy" || claimed === "idle") return;
      if (claimed.kind === "ended") { this.follow(claimed.id); continue; }
      await this.give(claimed.brief);
      return;
    }
  }

  private async nameOf(sql: Sql | Db, person: string): Promise<string> {
    const { rows: [row] } = await sql.query<{ name: string | null }>("select name from users where id = $1", [person]);
    return row?.name ?? person;
  }

  /**
   * Give a claimed brief to the bot's CamelRun v2 manager agent (`POST /v2/agents/:id/runs`).
   * Enforces `LocalEndUserCredits` (`spendLimitUsd` + `trackV2Run`, always `whileRunning: "queue"`).
   */
  private async give(brief: any, resend = false): Promise<void> {
    const { db } = this.config;
    try {
      if (!this.hasV2 && this.config.agents && this.config.call && this.config.draft) {
        await mountDraft(this.config.agents.runtime, brief.agent, await this.config.draft(brief.bot));
        const body = {
          text: brief.prompt, requestId: brief.request, from: { id: brief.person, name: await this.nameOf(db, brief.person) }, bucket: BUILDER_BUCKET, output: { schema: MANAGER_OUTPUT }, metadata: { brief: brief.id },
        };
        try { await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/prompt`, { ...body, endUser: brief.person }, CALL_MS, "send the brief to the bot's manager agent"); }
        catch (error) {
          if (!unknownEndUser(error)) throw error;
          console.error(JSON.stringify({ type: "manager_brief_payer_fallback", brief: brief.id, person: brief.person, error: (error as Error).message.slice(0, 300) }));
          await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/prompt`, body, CALL_MS, "send the brief to the bot's manager agent");
        }
        console.log(JSON.stringify({ type: resend ? "manager_brief_resent" : "manager_brief_sent", brief: brief.id, bot: brief.bot, agent: brief.agent, person: brief.person }));
      } else {
        let spendLimitUsd: number | undefined;
        if (this.config.credits?.isLocal) {
          const rem = await this.config.credits.remaining(brief.person, BUILDER_BUCKET);
          if (!rem.allowed) {
            const message = this.config.dayUsed?.() ?? rem.refusal ?? "Daily AI credit limit reached.";
            await db.query(
              "update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1 and state = 'sent'",
              [brief.id, message, JSON.stringify({ status: "failed", error: message })],
            );
            this.follow(brief.id);
            return;
          }
          if (rem.enabled) spendLimitUsd = this.config.credits.gptSpendLimitUsd(rem.rawUsd);
        }

        const baseCommit = !resend && !brief.base_commit && this.config.headCommit
          ? await this.config.headCommit(brief.bot).catch(() => null)
          : null;
        if (baseCommit) {
          await db.query("update manager_briefs set base_commit = coalesce(base_commit, $2) where id = $1", [brief.id, baseCommit]).catch(() => {});
        }

        const run = await this.v2Call<V2Run>("POST", `/agents/${encodeURIComponent(brief.agent)}/runs`, {
          prompt: brief.prompt,
          actor: brief.person,
          idempotencyKey: brief.request,
          // Always "queue": preserves per-bot FIFO ordering and is mandatory whenever spendLimitUsd is set.
          whileRunning: "queue",
          maxSteps: MANAGER_V2_MAX_STEPS,
          outputSchema: MANAGER_OUTPUT,
          ...(spendLimitUsd !== undefined ? { spendLimitUsd } : {}),
          wait: false,
        });

        if (run?.id) {
          await db.query("update manager_briefs set v2_run_id = $2 where id = $1", [brief.id, run.id]).catch(() => {});
          if (this.config.credits?.isLocal) {
            void this.config.credits.trackV2Run(run.id, brief.agent, brief.person, BUILDER_BUCKET).catch(error => {
              console.error(JSON.stringify({ type: "local_credit_manager_track_failed", brief: brief.id, run: run.id, error: (error as Error).message }));
            });
          }
        }
        console.log(JSON.stringify({ type: resend ? "manager_brief_resent" : "manager_brief_sent", brief: brief.id, bot: brief.bot, agent: brief.agent, run: run?.id ?? null, person: brief.person }));
      }
    } catch (error) {
      this.invalidateEnsured(brief.bot);
      const status = (error as { status?: number }).status;
      if (status && status >= 400 && status < 500) {
        const code = (error as { code?: string }).code;
        const message = (status === 402 && (code === "END_USER_CREDIT" || code === "insufficient_credits") ? this.config.dayUsed?.() : undefined) ?? (error as Error).message.slice(0, 500);
        await db.query("update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1 and state = 'sent'", [brief.id, message, JSON.stringify({ status: "failed", error: message })]);
        this.follow(brief.id);
        return;
      }
      console.error(JSON.stringify({ type: "manager_brief_send_failed", brief: brief.id, error: (error as Error).message.slice(0, 300) }));
    }
    const allowed = await this.allowed(db, brief.bot, brief.person);
    const { rows: [current] } = await db.query("select error from manager_briefs where id = $1", [brief.id]);
    if (current?.error === MANAGER_STOP_REQUESTED) await this.undo(brief, "requested");
    else if (allowed !== "ok") await this.undo(brief, allowed);
  }

  private async undo(brief: { id: string; bot: string; agent: string; request: string }, why: "removed" | "requested") {
    try {
      if (!this.hasV2 && this.config.call) {
        await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/abort`, { requestId: brief.request }, CALL_MS, "stop the manager agent's brief");
      } else {
        await this.v2Call("POST", `/agents/${encodeURIComponent(brief.agent)}/abort`, {});
      }
    } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    console.log(JSON.stringify({ type: "manager_brief_stopped", brief: brief.id, bot: brief.bot, why }));
  }

  follow(id: string) {
    if (this.following.has(id)) return;
    this.following.add(id);
    const until = Date.now() + (this.config.followMs ?? 2 * MANAGER_LIMITS.maxSeconds * 1000);
    void (async () => {
      try {
        while (Date.now() < until) if (await this.step(id, 20)) return;
      } catch (error) {
        console.error(JSON.stringify({ type: "manager_brief_follow_failed", brief: id, error: (error as Error).message }));
      } finally {
        this.following.delete(id);
      }
    })();
  }

  private async readV2Run(agent: string, idempotencyKey: string, waitSeconds: number): Promise<V2Run | null> {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      let run: V2Run;
      try {
        run = await this.v2Call<V2Run>(
          "GET",
          `/agents/${encodeURIComponent(agent)}/runs/${encodeURIComponent(idempotencyKey)}?by=idempotency-key`,
          undefined,
          CALL_MS,
        );
      } catch (error) {
        if ((error as { status?: number }).status === 404) return null;
        throw error;
      }
      if ((run.status !== "queued" && run.status !== "running") || Date.now() >= deadline) return run;
      await pause(Math.min(deadline - Date.now(), 500));
    }
  }

  async step(id: string, waitSeconds = 0): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query("select * from manager_briefs where id = $1", [id]);
    if (!row || row.state === "delivered" || row.state === "undelivered") return true;
    if (row.state === "pending") {
      await this.dispatch(row.bot);
      if ((await db.query("select state from manager_briefs where id = $1", [id])).rows[0]?.state === "pending") {
        if (waitSeconds) await pause(1_000);
        return false;
      }
      return this.step(id, waitSeconds);
    }
    if (row.state === "sent") {
      let v2Run: V2Run | null = null;
      let record: RequestRecord | null = null;
      if (!this.hasV2 && this.config.call) {
        try {
          record = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}/requests/${encodeURIComponent(row.request)}${waitSeconds ? `?wait=${waitSeconds}` : ""}`, undefined, (waitSeconds + 10) * 1000, "read the manager agent's run") as RequestRecord;
        } catch (error) {
          if ((error as { status?: number }).status !== 404) throw error;
        }
      } else {
        v2Run = await this.readV2Run(row.agent, row.request, waitSeconds);
        record = v2Run ? v2RecordFromRun(v2Run, row.request) : null;
      }
      if (!record) {
        if (Date.now() - new Date(row.sent_at ?? row.created_at).getTime() <= NEVER_TAKEN.resendMs) {
          if (waitSeconds) await pause(1_000);
          return false;
        }
        if (row.resends < NEVER_TAKEN.resends) {
          const { rowCount } = await db.query("update manager_briefs set resends = resends + 1, sent_at = now() where id = $1 and state = 'sent' and resends = $2", [id, row.resends]);
          if (rowCount) await this.give(row, true);
          return false;
        }
        await db.query("update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1 and state = 'sent'",
          [id, NEVER_TAKEN.error, JSON.stringify({ status: "failed", error: NEVER_TAKEN.error })]);
      } else if (record.state !== "completed") {
        const began = record.began ?? record.startedAt ?? new Date(row.sent_at ?? row.created_at).getTime();
        if (row.error === MANAGER_STOP_REQUESTED || (Number.isFinite(began) && Date.now() - began > MANAGER_OVERDUE_MS)) {
          if (row.error !== MANAGER_STOP_REQUESTED) await db.query("update manager_briefs set error = $2 where id = $1 and state = 'sent'", [id, MANAGER_TIMEOUT]);
          if (!this.hasV2 && this.config.call) {
            await this.config.call("POST", `/v1/agents/${encodeURIComponent(row.agent)}/abort`, { requestId: row.request }, CALL_MS, row.error === MANAGER_STOP_REQUESTED ? "stop the requested manager brief" : "stop an overdue manager brief");
          } else {
            await this.v2Call("POST", `/agents/${encodeURIComponent(row.agent)}/abort`, {});
          }
        }
        if (row.status === "queued" && (v2Run ? v2Run.status === "running" : (record.began !== undefined || record.startedAt !== undefined))) {
          await db.query("update manager_briefs set status = 'running', v2_run_id = coalesce(v2_run_id, $2) where id = $1 and status = 'queued'", [id, v2Run?.id ?? null]);
        }
        return false;
      } else {
        const settled = answerOf(record);
        const { costUsd } = settled;
        const timedOut = row.error === MANAGER_TIMEOUT && settled.status === "stopped";
        const status = timedOut ? "failed" : settled.status;
        const answer = timedOut ? { ...settled.answer, status: "failed", error: MANAGER_TIMEOUT }
          : row.error === MANAGER_STOP_REQUESTED && settled.status === "stopped" ? { ...settled.answer, note: MANAGER_STOP_REQUESTED } : settled.answer;
        const endCommit = this.config.headCommit ? await this.config.headCommit(row.bot).catch(() => null) : null;
        const errorText = typeof answer.error === "string" ? answer.error : null;
        const ended = await db.query(`update manager_briefs set state = 'ended', status = $2, output = $3, error = $4, cost_usd = $5, v2_run_id = coalesce(v2_run_id, $6), end_commit = coalesce(end_commit, $7), ended_at = now(),
            saved_hash = case when ($3::jsonb ->> 'saved')::boolean then (select saved_hash from app_bots where bot = manager_briefs.bot) end
          where id = $1 and state = 'sent' returning id`, [id, status, JSON.stringify(answer), errorText, costUsd, v2Run?.id ?? null, endCommit]);
        if (!ended.rowCount) return true;
        const objective = typeof answer.objective === "string" ? answer.objective.replace(/\s+/g, " ").trim().slice(0, 200) : "";
        if (objective) await db.query("update bot_managers set objective = $2, objective_at = now() where bot = $1", [row.bot, objective]);
        if (v2Run && this.config.credits?.isLocal) {
          await this.config.credits.settleV2Run(v2Run.id, row.person, BUILDER_BUCKET, costUsd, row.agent, v2Run.startedAt).catch(error => {
            console.error(JSON.stringify({ type: "local_credit_manager_settle_failed", brief: id, run: v2Run.id, bot: row.bot, person: row.person, error: (error as Error).message }));
          });
        }
        const errorCode = timedOut ? "timeout" : settled.errorCode;
        const outputTokens = typeof v2Run?.usage?.outputTokens === "number" ? v2Run.usage.outputTokens : settled.outputTokens;
        console.log(JSON.stringify({ type: "manager_brief_ended", brief: id, run: v2Run?.id ?? null, bot: row.bot, person: row.person, status, costUsd, errorCode, error: errorText, outputTokens }));
      }
      await this.dispatch(row.bot).catch(error => console.error(JSON.stringify({ type: "manager_dispatch_failed", bot: row.bot, error: (error as Error).message })));
    }
    return this.deliver(id);
  }

  private async deliver(id: string): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query(`select t.*, d.name, t.created_at < now() - interval '${DELIVER_FOR}' as stale,
        (select c.detail->'name'->>'from' from bot_changes c
          where c.bot = t.bot and c.kind = 'renamed' and c.at >= t.created_at
          order by c.at asc, c.id asc limit 1) as renamed_from
      from manager_briefs t left join discord_bots d using (bot) where t.id = $1`, [id]);
    if (!row || row.state !== "ended") return true;
    const currentName = row.name ?? row.bot;
    const renamedFrom = typeof row.renamed_from === "string" && row.renamed_from && row.renamed_from !== currentName ? row.renamed_from : undefined;
    try {
      await this.config.sendNotice({
        originalBuilder: row.builder_agent, owner: row.person, requestId: row.notice, v2RunId: row.v2_run_id ?? null,
        body: async sql => {
          const still = await botAccess(sql, row.person, row.bot);
          const answer = still ? row.output ?? { status: "failed", error: row.error ?? "it ended without an answer" }
            : { status: "stopped", note: "They no longer work on this bot, so its manager's answer isn't shown." };
          return {
            text: managerAnswerBlock(currentName, row.agent, answer, row.id, { botId: row.bot, ...(renamedFrom ? { renamedFrom } : {}) }),
            from: { id: row.person, name: `@${currentName}'s manager` }, metadata: { brief: id },
          };
        },
      });
    } catch (error) {
      const { status } = error as { status?: number };
      console.error(JSON.stringify({ type: "manager_brief_delivery_failed", brief: id, status: status ?? null, error: (error as Error).message.slice(0, 300) }));
      if (row.stale || (status && status >= 400 && status < 500 && status !== 409 && status !== 429)) {
        await db.query("update manager_briefs set state = 'undelivered' where id = $1 and state = 'ended'", [id]);
        return true;
      }
      return false;
    }
    await db.query("update manager_briefs set state = 'delivered', delivered_at = now() where id = $1 and state = 'ended'", [id]);
    return true;
  }

  async sweep(): Promise<void> {
    const { rows } = await this.config.db.query(`select id from manager_briefs where state in ('pending', 'sent', 'ended') and ($1::text is null or id > $1) order by id limit 200`, [this.sweepAfter]);
    this.sweepAfter = rows.length === 200 ? rows[rows.length - 1]!.id : null;
    for (const { id } of rows) {
      if (this.following.has(id)) continue;
      try { await this.step(id); }
      catch (error) { console.error(JSON.stringify({ type: "manager_brief_sweep_failed", brief: id, error: (error as Error).message })); }
    }
  }

  /** Whether the bot's v2 manager agent works on a brief now (one under way or queued). */
  async busy(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query<{ agent: string; open: boolean }>(`
      select coalesce(m.v2_agent, m.agent) as agent,
        exists (select 1 from manager_briefs t where t.bot = m.bot and t.state in ('pending', 'sent')) as open
      from bot_managers m where m.bot = $1`, [bot]);
    if (!row) return false;
    if (row.open) return true;
    try {
      if (!this.hasV2 && this.config.call) {
        const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, 5_000, "read the manager agent") as { busy?: boolean; queuedRuns?: number };
        return found.busy === true || (found.queuedRuns ?? 0) > 0;
      }
      const found = await this.v2Call<{ status?: string; activeRunId?: string | null }>("GET", `/agents/${encodeURIComponent(row.agent)}`, undefined, 5_000);
      return found.status === "running" || Boolean(found.activeRunId);
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  /**
   * The active brief a manager agent's tool call belongs to.
   * Matches by either `request` (idempotencyKey) or `v2_run_id` (signed in CamelRun v2 tool JWT `req` claim),
   * falling back to looking up the run's `idempotencyKey` if a tool fires before `v2_run_id` was persisted.
   */
  async briefOfRun(agent: string, request: string | undefined): Promise<{ id: string; person: string } | null> {
    if (!request) return null;
    const { rows: [row] } = await this.config.db.query<{ id: string; person: string }>(
      "select id, person from manager_briefs where agent = $1 and (request = $2 or v2_run_id = $2) and state = 'sent'",
      [agent, request],
    );
    if (row) return { id: row.id, person: row.person };
    if (!this.hasV2) return null;
    try {
      const run = await this.v2Call<V2Run>("GET", `/agents/${encodeURIComponent(agent)}/runs/${encodeURIComponent(request)}`, undefined, 5_000);
      if (run?.idempotencyKey) {
        const { rows: [byKey] } = await this.config.db.query<{ id: string; person: string }>(
          "select id, person from manager_briefs where agent = $1 and request = $2 and state = 'sent'",
          [agent, run.idempotencyKey],
        );
        if (byKey) {
          await this.config.db.query("update manager_briefs set v2_run_id = $2 where id = $1 and v2_run_id is null", [byKey.id, request]).catch(() => {});
          return { id: byKey.id, person: byKey.person };
        }
      }
    } catch {
      // Unknown run or non-v2 request id.
    }
    return null;
  }

  async undeliveredFailure(person: string, builder: string, notice: string, agent: string, request: string): Promise<number | undefined> {
    const { rows: [row] } = await this.config.db.query<{ ended_at: Date }>(`select ended_at from manager_briefs
      where id = $1 and request = $1 and person = $2 and builder_agent = $3 and notice = $4 and agent = $5
        and state = 'undelivered' and status = 'failed' and ended_at is not null`, [request, person, builder, notice, agent]);
    return row?.ended_at.getTime();
  }

  async recordPreview(brief: string, run: number) {
    await this.config.db.query("update manager_briefs set preview_runs = array_append(coalesce(preview_runs, '{}'), $2::int) where id = $1", [brief, run]);
  }

  async sentBy(requests: readonly string[], builderAgent: string): Promise<Brief[]> {
    if (!requests.length) return [];
    const { rows } = await this.config.db.query("select * from manager_briefs where builder_request = any($1) and builder_agent = $2 order by created_at, id", [requests, builderAgent]);
    return rows.map(rowBrief);
  }

  async activity(bot: string, limit = ACTIVITY_LIMIT) {
    const { db } = this.config;
    const [{ rows: [manager] }, { rows }] = await Promise.all([
      db.query("select objective from bot_managers where bot = $1", [bot]),
      db.query(`select t.id, t.person, t.status, t.output ->> 'summary' as summary, t.saved_hash is not null as saved, t.released_version, t.created_at, t.ended_at,
          u.name as person_name, u.avatar_url
        from manager_briefs t left join users u on u.id = t.person where t.bot = $1 order by t.created_at desc, t.id desc limit $2`, [bot, Math.min(limit, ACTIVITY_LIMIT)]),
    ]);
    const open = rows.filter(row => row.status === "queued" || row.status === "running").reverse().map(row => row.id as string);
    return {
      objective: (manager?.objective as string | null) ?? null,
      briefs: rows.map(row => ({
        id: row.id as string, status: row.status as BriefStatus,
        queuePosition: open.includes(row.id) ? open.indexOf(row.id) + 1 : null,
        requester: { id: row.person as string, name: (row.person_name as string | null) ?? null, avatarUrl: (row.avatar_url as string | null) ?? null },
        summary: typeof row.summary === "string" ? row.summary.slice(0, 300) : null,
        saved: row.saved === true, releasedVersion: (row.released_version as number | null) ?? null,
        createdAt: row.created_at.toISOString(), endedAt: row.ended_at?.toISOString() ?? null,
      })),
    };
  }

  async state(person: string, id: string) {
    const { rows: [row] } = await this.config.db.query("select id, bot, status, state, error, output from manager_briefs where id = $1 and person = $2", [id, person]);
    if (!row || !await botAccess(this.config.db, person, row.bot)) return null;
    const output = row.output as Record<string, unknown> | null;
    const answer = output ? {
      ...(typeof output.summary === "string" ? { summary: output.summary } : {}),
      ...(["passed", "failed", "not_run"].includes(String(output.checks)) ? { checks: output.checks } : {}),
      ...(typeof output.saved === "boolean" ? { saved: output.saved } : {}),
      ...(Array.isArray(output.questions) ? { questions: output.questions.filter(question => typeof question === "string") } : {}),
    } : null;
    return { id: row.id, status: row.status, state: row.state, error: row.error, answer };
  }

  async stop(person: string, id: string): Promise<boolean> {
    const { db } = this.config;
    const { rows: [found] } = await db.query("select bot from manager_briefs where id = $1 and person = $2", [id, person]);
    if (!found) return false;
    const stopped = await this.locked(found.bot, async sql => {
      const { rows: [row] } = await sql.query("select * from manager_briefs where id = $1 and person = $2", [id, person]);
      if (!row || await this.allowed(sql, row.bot, person) !== "ok") return null;
      if (row.state === "pending") {
        await sql.query("update manager_briefs set state = 'ended', status = 'stopped', error = null, output = $2, ended_at = now() where id = $1 and state = 'pending'",
          [id, JSON.stringify({ status: "stopped", note: MANAGER_STOP_REQUESTED })]);
      } else if (row.state === "sent") {
        await sql.query("update manager_briefs set error = $2 where id = $1 and state = 'sent'", [id, MANAGER_STOP_REQUESTED]);
      }
      return row;
    });
    if (!stopped) return false;
    if (stopped.state === "sent") await this.undo(stopped, "requested");
    this.follow(id);
    if (stopped.state === "pending") await this.dispatch(stopped.bot);
    return true;
  }

  async removed(bot: string, person: string): Promise<void> {
    const found = await this.locked(bot, async sql => {
      const { rows } = await sql.query<{ id: string }>(`update manager_briefs set state = 'ended', status = 'stopped', output = $3, ended_at = now()
        where bot = $1 and person = $2 and state = 'pending' returning id`, [bot, person, JSON.stringify(stoppedAnswer("removed"))]);
      const { rows: [running] } = await sql.query("select id, bot, agent, request from manager_briefs where bot = $1 and person = $2 and state = 'sent'", [bot, person]);
      return { ended: rows.map(row => row.id), running };
    });
    if (found?.running) await this.undo(found.running, "removed");
    for (const id of found?.ended ?? []) this.follow(id);
  }

  async remove(bot: string) {
    this.invalidateEnsured(bot);
    const agent = await this.agentOf(bot);
    if (!agent) return;
    try {
      if (!this.hasV2 && this.config.call) {
        await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(agent)}`, undefined, CALL_MS, "delete the manager agent");
      } else {
        await this.v2Call("DELETE", `/agents/${encodeURIComponent(agent)}`);
      }
    } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    await this.config.db.query("delete from bot_managers where bot = $1", [bot]);
  }
}
