import { createHash } from "node:crypto";
import type { Db } from "../db.ts";
import { BUILDER_V2_MANAGER_TOOLS_PATH, V2_COMPACT_ON_IDLE, V2_COMPACT_THRESHOLD_TOKENS, v2RuntimeUrl, type BuilderV2Tenant } from "../app/builder-v2.ts";
import { CamelRunError, DATA_POLICY } from "../app/camelrun.ts";
import { guideDoc, leanWorkerInstructions, leanWorkerV2Core, withoutTemplates, type PromptMode } from "./guides.ts";
import { CODE_SKILL_SLUGS } from "./skills.ts";
import { HEAL_SUBJECT } from "../ops/heal-verdict.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections } from "./worker-shapes.ts";
export { WORKER_OUTPUT, WORKER_SECTIONS, guideSections };

/**
 * CamelRun v2 self-healing shadow worker support.
 *
 * Interactive `work_on_bot` tasks are handled exclusively by 1 CamelRun v2 manager agent per bot
 * (`src/api/bot-managers.ts`). `ensureHeal` provisions a CamelRun v2 agent bound to the scratch CamelFS repository
 * (`repoId`), and `remove` cleans up shadow heal agents for a deleted bot.
 */

const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

export function workerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-worker";
  return `camel-bot-worker-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

export const HEAL_SCHEMA_INSTRUCTIONS = `For state:sql_schema (a missing table or column), fix schema initialization in the code on first use. Use create table if not exists, or check for and add the missing column with ALTER TABLE, preserving existing rows. Follow the SQL rules in the bot-authoring guide and docs/storage.md. Do not hide the error, drop data, or rely on manually changing a database: replay starts from a copy of the live database for each event.`;

export const WORKER_INSTRUCTIONS = [
  guideDoc("bot-worker.md"),
  guideSections(guideDoc("builder.md"), WORKER_SECTIONS),
  guideDoc("bot-authoring.md"),
].join("\n");

const WORKER_V2_PREAMBLE = [
  "Your bot's source repository (CamelFS) is mounted directly in your workspace.",
  "Use your built-in file tools (`read`, `edit`, `write`, `delete_file`, `grep`, `list_files`) with relative paths like `bot.ts`, `NOTES.md`, `lib/...`, and `ui/...` (never prefix with `/bot/`). On large files, pass `offset` and `limit` to `read`.",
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

/** The builder tools a manager has (no release/approval/install tools, no direct `*_draft_file` tools). */
export const WORKER_TOOLS = ["search_voices", "read_sdk_reference", "read_guide", "use_template", "check", "save", "list_image_assets", "preview", "preview_ui", "preview_data", "preview_transcript", "read_test_server", "logs", "failures", "versions", "read_version_file"] as const;

/** Tools available during a shadow self-healing attempt (read & check only). */
export const HEAL_TOOLS = ["read_sdk_reference", "read_guide", "check", "logs", "failures", "versions", "read_version_file"] as const;

export function healKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-heal-${bot}` : `bot-heal-${envPart(publicUrl)}-${bot}`;
}

export interface WorkersConfig {
  db: Db;
  publicUrl: string;
  toolsUrl?: string;
  v2Tenant?: BuilderV2Tenant;
  v2Url?: string;
  v2ApiKey?: string;
  v2Fetch?: typeof globalThis.fetch;
  model?: string;
  prompt?: PromptMode;
  templates?: boolean;
  /** Attach CamelRun v2 First-Class Skills (`CODE_SKILL_SLUGS`) to v2 heal agents (default `true`). */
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
    return (this.config.v2Url ?? v2RuntimeUrl(this.config.v2Tenant)).replace(/\/+$/, "");
  }

  private get v2ApiKey(): string {
    const key = this.config.v2Tenant?.apiKey ?? this.config.v2ApiKey;
    if (!key) throw new Error("CamelRun v2 credentials are not configured");
    return key;
  }

  private async v2Call<T>(method: string, path: string, body?: unknown, timeoutMs = CALL_MS): Promise<T> {
    const response = await (this.config.v2Fetch ?? fetch)(`${this.v2BaseUrl}${path}`, {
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
    const { publicUrl, model, prompt } = this.config;
    const slug = workerDefinitionKey(publicUrl);
    const toolsUrl = this.config.toolsUrl ?? new URL(BUILDER_V2_MANAGER_TOOLS_PATH, publicUrl).toString();
    const useSkills = this.config.useSkills !== false;
    const instructions = workerV2Instructions(this.config.templates !== false, useSkills, prompt);
    await this.v2Call("PUT", `/definitions/${encodeURIComponent(slug)}`, {
      name: "camel-bot-worker",
      instructions,
      ...DATA_POLICY,
      ...(model ? { model } : {}),
      spendLimitUsd: 0,
      compactOnIdle: V2_COMPACT_ON_IDLE,
      builtins: ["files", "web_search", "web_fetch"],
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" }, audience: toolsUrl }],
    });
    return slug;
  }

  /** Provision a CamelRun v2 heal worker bound directly to the scratch CamelFS repository. */
  async ensureHeal(bot: string, scratch: { id: string }): Promise<string> {
    const definition = await this.definitionId();
    const useSkills = this.config.useSkills !== false;
    const made = await this.v2Call<{ id: string }>("PUT", `/agents/${encodeURIComponent(healKey(this.config.publicUrl, bot))}`, {
      definition,
      repoId: scratch.id,
      compactThresholdTokens: V2_COMPACT_THRESHOLD_TOKENS,
      compactOnIdle: V2_COMPACT_ON_IDLE,
      ...(useSkills ? { skills: [...CODE_SKILL_SLUGS] } : {}),
      toolIdentity: { subject: HEAL_SUBJECT, context: { builder: "worker", bot, heal: true } },
    });
    return made.id;
  }

  async remove(bot: string) {
    const { rows: heal } = await this.config.db.query(`select distinct agent from heal_attempts where bot = $1 and mode = 'shadow' and agent is not null
      and agent not in (select agent from heal_attempts where mode = 'on' and agent is not null)`, [bot]);
    for (const { agent } of heal) {
      try {
        await this.v2Call("DELETE", `/agents/${encodeURIComponent(agent)}`);
      } catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    }
  }
}
