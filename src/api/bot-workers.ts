import { createHash } from "node:crypto";
import type { Agents, DefinitionInput, VolumeHandle } from "@camelai/run";
import type { Db } from "../db.ts";
import { BUILDER_BUCKET } from "../app/credits.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, BUILDER_V2_RUNTIME, V2_COMPACT_THRESHOLD_TOKENS, type BuilderV2Tenant } from "../app/builder-v2.ts";
import { CamelRunError, DATA_POLICY } from "../app/camelrun.ts";
import { mountDraft } from "./drafts.ts";
import { guideDoc, leanWorkerInstructions, leanWorkerV2Core, withoutTemplates, type PromptMode } from "./guides.ts";
import { CODE_SKILL_SLUGS } from "./skills.ts";
import { HEAL_BUCKET, HEAL_SUBJECT } from "../ops/heal-verdict.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections } from "./worker-shapes.ts";
export { WORKER_OUTPUT, WORKER_SECTIONS, guideSections };

/**
 * Legacy worker definitions and v2 self-healing worker support.
 *
 * Interactive `work_on_bot` tasks are handled exclusively by 1 CamelRun v2 manager agent per bot
 * (`src/api/bot-managers.ts`). Zero v1 worker agents are created or polled here; `ensureHeal` provisions
 * a CamelRun v2 agent bound to the scratch CamelFS repository (`repoId`), and `busy`/`stop`/`remove` speak `/v2/`.
 */

const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

export function workerKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-worker-${bot}` : `bot-worker-${envPart(publicUrl)}-${bot}`;
}

export function workerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-worker";
  return `camel-bot-worker-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

export function workerAudience(tenant: string, publicUrl: string): string {
  return `urn:camelrun:${tenant}:${workerDefinitionKey(publicUrl)}`;
}

export const HEAL_SCHEMA_INSTRUCTIONS = `For state:sql_schema (a missing table or column), fix schema initialization in the code on first use. Use create table if not exists, or check for and add the missing column with ALTER TABLE, preserving existing rows. Follow the SQL rules in the bot-authoring guide and docs/storage.md. Do not hide the error, drop data, or rely on manually changing a database: replay starts from a copy of the live database for each event.`;

export const WORKER_INSTRUCTIONS = [
  guideDoc("bot-worker.md"),
  guideSections(guideDoc("builder.md"), WORKER_SECTIONS),
  guideDoc("bot-authoring.md"),
].join("\n");

const WORKER_V2_PREAMBLE = [
  "Your bot's source repository (CamelFS) is mounted directly in your workspace.",
  "Use your built-in file tools (`read_file`, `edit_file`, `write_file`, `delete_file`, `grep`, `list_files`) with relative paths like `bot.ts`, `NOTES.md`, `lib/...`, and `ui/...` (never prefix with `/bot/`). On large files, pass `offset` and `limit` to `read_file`.",
  "For exact SDK types (`references/sdk.d.ts`) and Discord, Pages, SQL, Voice, AI, and integration guides, use your attached `<skills>` via `read_skill` and `search_skills`.",
].join(" ");

export const workerInstructions = (prompt: PromptMode | undefined, templates = true) => {
  const text = prompt === "lean" ? leanWorkerInstructions(templates) : WORKER_INSTRUCTIONS;
  return templates ? text : withoutTemplates(text);
};

export const workerV2Instructions = (templates = true, useSkills = true, prompt?: PromptMode) =>
  useSkills
    ? `${WORKER_V2_PREAMBLE}\n\n${leanWorkerV2Core(templates)}`
    : workerInstructions(prompt, templates);

/** The builder tools a manager/worker has (no release/approval/install tools, no direct `*_draft_file` tools). */
export const WORKER_TOOLS = ["search_voices", "read_sdk_reference", "read_guide", "use_template", "check", "save", "preview", "preview_ui", "preview_data", "preview_transcript", "read_test_server", "logs", "failures", "versions", "read_version_file"] as const;

/** Tools available during a shadow self-healing attempt (read & check only). */
export const HEAL_TOOLS = ["read_sdk_reference", "read_guide", "check", "logs", "failures", "versions", "read_version_file"] as const;

export function healKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-heal-${bot}` : `bot-heal-${envPart(publicUrl)}-${bot}`;
}

export const MAX_WORKERS = 9;

export function workerName(bot: string): string {
  return `bot-${bot.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 64);
}

export const STARTING_SECONDS = 30;

export type OperatorCall = (method: string, path: string, body: unknown, deadlineMs: number, what: string) => Promise<unknown>;

export interface WorkersConfig {
  db: Db;
  agents?: Agents;
  publicUrl: string;
  toolsUrl?: string;
  v2Tenant?: BuilderV2Tenant;
  v2Url?: string;
  v2ApiKey?: string;
  v2Fetch?: typeof globalThis.fetch;
  tenantId?: () => Promise<string>;
  call?: OperatorCall;
  model?: string;
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
  prompt?: PromptMode;
  templates?: boolean;
  /** Attach CamelRun v2 First-Class Skills (`CODE_SKILL_SLUGS`) to v2 worker/heal agents (default `true`). */
  useSkills?: boolean;
}

const CALL_MS = 10_000;

export class BotWorkers {
  private readonly config: WorkersConfig;
  private definition?: Promise<string>;

  constructor(config: WorkersConfig) {
    this.config = config;
  }

  private get v2BaseUrl(): string {
    return (this.config.v2Url ?? BUILDER_V2_RUNTIME).replace(/\/+$/, "");
  }

  private get v2ApiKey(): string | undefined {
    return this.config.v2Tenant?.apiKey ?? this.config.v2ApiKey;
  }

  private async v2Call<T>(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<T> {
    const apiKey = this.v2ApiKey;
    if (!apiKey) throw new Error("CamelRun v2 credentials are not configured");
    const response = await (this.config.v2Fetch ?? fetch)(`${this.v2BaseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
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
      throw new CamelRunError(
        response.status,
        String(payload?.error?.message ?? payload?.error ?? payload?.message ?? `CamelRun v2 answered ${response.status}`),
        typeof payload?.error?.code === "string" ? payload.error.code : undefined,
      );
    }
    return payload as T;
  }

  definitionId(): Promise<string> {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const { publicUrl, model, thinking, prompt } = this.config;
    const slug = workerDefinitionKey(publicUrl);
    const toolsUrl = this.config.toolsUrl ?? new URL(BUILDER_V2_MANAGER_TOOLS_PATH, publicUrl).toString();
    if (!this.v2ApiKey && this.config.agents && this.config.tenantId) {
      const body: DefinitionInput & { mcpServers: Array<NonNullable<DefinitionInput["mcpServers"]>[number]> } = {
        name: "camel-bot-worker",
        description: "Works on one of a person's camel-bots bots in the background, for their camel-builder",
        systemPrompt: workerInstructions(prompt, this.config.templates !== false),
        fileTools: true,
        ...DATA_POLICY,
        ...(model ? { model } : {}),
        ...(thinking ? { thinkingLevel: thinking } : {}),
        mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" }, exposure: "direct", audience: workerAudience(await this.config.tenantId(), publicUrl) }],
        applyOnUpdate: true,
      };
      return (await this.config.agents.runtime.upsertDefinition(slug, body)).id;
    }
    const useSkills = this.config.useSkills !== false;
    const instructions = workerV2Instructions(this.config.templates !== false, useSkills, prompt);
    await this.v2Call("PUT", `/definitions/${encodeURIComponent(slug)}`, {
      name: "camel-bot-worker",
      instructions,
      ...DATA_POLICY,
      ...(model ? { model } : {}),
      spendLimitUsd: 0,
      builtins: ["files", "web_search", "web_fetch"],
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" }, audience: toolsUrl }],
    });
    return slug;
  }

  /** Legacy method retained for type compatibility; interactive bots use BotManagers.ensure. */
  async ensure(owner: string, bot: string, draft: VolumeHandle | { id: string }): Promise<string> {
    const definition = await this.definitionId();
    if (!this.v2ApiKey && this.config.agents) {
      const { session } = await this.config.agents.runtime.upsertAgent(workerKey(this.config.publicUrl, bot), {
        definition, subject: owner, context: { builder: "worker", bot }, name: "bot-worker", bucket: BUILDER_BUCKET,
      });
      await mountDraft(this.config.agents.runtime, session.id, { id: draft.id });
      return session.id;
    }
    const useSkills = this.config.useSkills !== false;
    const made = await this.v2Call<{ id: string }>("PUT", `/agents/${encodeURIComponent(workerKey(this.config.publicUrl, bot))}`, {
      definition,
      repoId: draft.id,
      compactThresholdTokens: V2_COMPACT_THRESHOLD_TOKENS,
      ...(useSkills ? { skills: [...CODE_SKILL_SLUGS] } : {}),
      toolIdentity: { subject: owner, context: { builder: "worker", bot } },
    });
    return made.id;
  }

  /** Provision a CamelRun v2 heal worker bound directly to the scratch CamelFS repository. */
  async ensureHeal(bot: string, scratch: { id: string }): Promise<string> {
    const definition = await this.definitionId();
    if (!this.v2ApiKey && this.config.agents) {
      const { session } = await this.config.agents.runtime.upsertAgent(healKey(this.config.publicUrl, bot), {
        definition, subject: HEAL_SUBJECT, context: { builder: "worker", bot, heal: true }, name: "bot-heal", bucket: HEAL_BUCKET,
      });
      await mountDraft(this.config.agents.runtime, session.id, scratch);
      return session.id;
    }
    const useSkills = this.config.useSkills !== false;
    const made = await this.v2Call<{ id: string }>("PUT", `/agents/${encodeURIComponent(healKey(this.config.publicUrl, bot))}`, {
      definition,
      repoId: scratch.id,
      compactThresholdTokens: V2_COMPACT_THRESHOLD_TOKENS,
      ...(useSkills ? { skills: [...CODE_SKILL_SLUGS] } : {}),
      toolIdentity: { subject: HEAL_SUBJECT, context: { builder: "worker", bot, heal: true } },
    });
    return made.id;
  }

  async busy(agent: string, handed?: Date): Promise<boolean> {
    if (!this.v2ApiKey) {
      if (!this.config.call) return false;
      try {
        const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(agent)}`, undefined, 5_000, "read the worker") as
          { busy?: boolean; queuedRuns?: number; requests?: Array<{ method?: string; startedAt?: number }> };
        if (found.busy === true || (found.queuedRuns ?? 0) > 0) return true;
        return !!handed && !(found.requests ?? []).some(request => request.method === "prompt" && (request.startedAt ?? 0) >= handed.getTime() - 5_000);
      } catch (error) {
        if ((error as { status?: number }).status === 404) return false;
        throw error;
      }
    }
    try {
      const found = await this.v2Call<{ busy?: boolean; status?: string; activeRunId?: string | null }>("GET", `/agents/${encodeURIComponent(agent)}`, undefined, 5_000);
      return found.busy === true || found.status === "running" || Boolean(found.activeRunId);
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  async holds(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query(
      `select agent, started_at, started_at > now() - make_interval(secs => $2) as starting from bot_workers where bot = $1 and started_at is not null`,
      [bot, STARTING_SECONDS],
    );
    return !!row && await this.busy(row.agent, row.starting ? row.started_at : undefined);
  }

  async stop(owner: string, agent: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query("select bot from bot_workers where agent = $1 and owner = $2", [agent, owner]);
    if (!row) return false;
    if (this.v2ApiKey) {
      await this.v2Call("POST", `/agents/${encodeURIComponent(agent)}/abort`, {}).catch((error: { status?: number }) => {
        if (error.status !== 404) throw error;
      });
    } else if (this.config.call) {
      await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, {}, 5_000, "stop the worker");
    }
    return true;
  }

  async remove(bot: string) {
    const { rows: heal } = await this.config.db.query(`select distinct agent from heal_attempts where bot = $1 and mode = 'shadow' and agent is not null
      and agent not in (select agent from heal_attempts where mode = 'on' and agent is not null)`, [bot]);
    for (const { agent } of heal) {
      try {
        if (this.v2ApiKey) await this.v2Call("DELETE", `/agents/${encodeURIComponent(agent)}`);
        else if (this.config.call) await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(agent)}`, undefined, 5_000, "delete the heal worker");
      } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    }
    const { rows: [row] } = await this.config.db.query("select agent from bot_workers where bot = $1", [bot]);
    if (!row) return;
    try {
      if (this.v2ApiKey) await this.v2Call("DELETE", `/agents/${encodeURIComponent(row.agent)}`);
      else if (this.config.call) await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, 5_000, "delete the worker");
    } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    await this.config.db.query("delete from bot_workers where bot = $1 and agent = $2", [bot, row.agent]);
  }
}
