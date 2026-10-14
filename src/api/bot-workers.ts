import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Agents, DefinitionInput, VolumeHandle } from "@camelai/run";
import type { Db } from "../db.ts";
import { mountDraft } from "./drafts.ts";

/**
 * camel-builder's workers: one camelRun agent per bot (`bot-worker-<bot>`), which camel-builder hands a task with
 * work_on_bot and which works on it in the background, while the person goes on talking with camel-builder. Its bot's
 * draft is mounted at its /bot for good; it keeps its own history from task to task, and the bot's NOTES.md. camelRun
 * starts each task as a background sub-agent of the person's camel-builder (a tool's spawn directive), queues tasks
 * given to a busy worker, and tells camel-builder when each ends (a notification, which also rolls the worker's spend
 * into camel-builder's spend limit; camelRun gives each running one an even share of what camel-builder may still
 * spend). Its tools are camel-builder's own server's (src/api/builder.ts), the ones about a
 * draft only, and they answer about its bot only. Releases, settings, installs and tokens stay camel-builder's, behind
 * the person's approval.
 */

/** Production's public URL, as src/api/builder.ts has it (its keys are the plain ones). */
const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

/** A bot's worker's key in camelRun: `bot-worker-<bot>` for production, `bot-worker-<8 hex of sha256(host)>-<bot>` elsewhere. */
export function workerKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-worker-${bot}` : `bot-worker-${envPart(publicUrl)}-${bot}`;
}

/** The worker definition's key, one per environment (as definitionKey). */
export function workerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-worker";
  return `camel-bot-worker-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

/** The workers' audience for the builder tools' server: their definition, in camelRun's namespace for the tenant. */
export function workerAudience(tenant: string, publicUrl: string): string {
  return `urn:camelrun:${tenant}:${workerDefinitionKey(publicUrl)}`;
}

/** camel-builder's guide's sections a worker needs too: how a draft is worked on, and what a bot is. */
const WORKER_SECTIONS = ["How you work", "Tokens and other people's text", "The bot module", "ctx", "Agents: conversations with tools"];

/**
 * `names`' sections of markdown guides (`## name` to the next `## `), in `names`' order; a missing one is an error, and
 * so is a name two of them have.
 */
export function guideSections(markdown: string | readonly string[], names: readonly string[]): string {
  const sections = [markdown].flat().flatMap(doc => doc.split(/^(?=## )/m).filter(section => section.startsWith("## ")));
  const named = (name: string) => sections.filter(section => section.slice(3, section.indexOf("\n")).trim() === name);
  return names.map(name => {
    const found = named(name);
    if (found.length !== 1) throw new Error(`The guides have ${found.length ? "more than one" : "no"} section "${name}"`);
    // Each ends with one blank line before the next.
    return `${found[0].trimEnd()}\n`;
  }).join("\n").trimEnd();
}

/** A markdown guide's opening: what comes before its first `## ` section (its title, and who the agent is). */
export function guideOpening(markdown: string): string {
  return markdown.split(/^(?=## )/m)[0].trimEnd();
}

/** What a worker is told: docs/bot-worker.md, then camel-builder's sections that are its too, then docs/bot-authoring.md. */
export const WORKER_INSTRUCTIONS = [
  readFileSync(new URL("../../docs/bot-worker.md", import.meta.url), "utf8"),
  guideSections(readFileSync(new URL("../../docs/builder.md", import.meta.url), "utf8"), WORKER_SECTIONS),
  readFileSync(new URL("../../docs/bot-authoring.md", import.meta.url), "utf8"),
].join("\n");

/** The builder tools a worker has: the ones about its draft, and nothing that releases, configures or asks. */
export const WORKER_TOOLS = ["read_sdk_reference", "check", "save", "preview", "preview_data", "preview_transcript", "logs", "versions", "read_version_file"] as const;

/**
 * Workers live at once per person, at most: each takes one of the tenant's busy agents, and a share of the budget. With
 * BUILDER_DELEGATE `always` it counts tasks, queued ones too: camelRun gives each its share of camel-builder's budget
 * when it is handed over, of what the others don't hold, split among the MAX_WORKERS slots.
 */
export const MAX_WORKERS = 3;

/** What a worker answers with (its notification's output), as docs/bot-worker.md asks it. */
export const WORKER_OUTPUT = {
  type: "object",
  properties: {
    summary: { type: "string", description: "What you did, for the person, in a sentence or two" },
    checks: { type: "string", enum: ["passed", "failed", "not_run"], description: "The last check (or save) of the draft as you leave it" },
    saved: { type: "boolean", description: "Whether this task saved the bot's code" },
    questions: { type: "array", items: { type: "string" }, description: "Questions for the person; empty when none" },
  },
  required: ["summary", "checks", "saved", "questions"],
  additionalProperties: false,
};

/** A worker's name for camel-builder (its notification's): `bot-<the bot's name>`, in camelRun's name shape. */
export function workerName(bot: string): string {
  return `bot-${bot.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 64);
}

/** How long a task just handed over holds its bot at most before camelRun shows its run (busy). */
export const STARTING_SECONDS = 30;

/** One call to camelRun's API with the operator's key, made once, with a deadline (Builder's operatorCall). */
export type OperatorCall = (method: string, path: string, body: unknown, deadlineMs: number, what: string) => Promise<unknown>;

export interface WorkersConfig {
  db: Db;
  agents: Agents;
  publicUrl: string;
  /** Where the workers' tools are: camel-builder's tool server. */
  toolsUrl: string;
  tenantId: () => Promise<string>;
  call: OperatorCall;
  model?: string;
  /** camel-builder's thinking level (BUILDER_THINKING), the workers' too. */
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
}

const CALL_MS = 5_000;

export class BotWorkers {
  private readonly config: WorkersConfig;
  private definition?: Promise<string>;

  constructor(config: WorkersConfig) {
    this.config = config;
  }

  /** The worker definition's id, made or updated once per process; a new revision reaches the live workers. */
  definitionId(): Promise<string> {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const { publicUrl, toolsUrl, model, thinking } = this.config;
    const body: DefinitionInput & { mcpServers: Array<NonNullable<DefinitionInput["mcpServers"]>[number]> } = {
      name: "camel-bot-worker",
      description: "Works on one of a person's camel-bots bots in the background, for their camel-builder",
      systemPrompt: WORKER_INSTRUCTIONS,
      fileTools: true,
      ...(model ? { model } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" }, exposure: "direct", audience: workerAudience(await this.config.tenantId(), publicUrl) }],
      applyOnUpdate: true,
    };
    return (await this.config.agents.runtime.upsertDefinition(workerDefinitionKey(publicUrl), body)).id;
  }

  /**
   * The bot's worker, made (or brought up to date) for its owner, with the bot's draft at /bot. Its subject and context
   * (`{ builder: "worker", bot }`) are set when it is made, out of the model's reach; the tools go by them.
   */
  async ensure(owner: string, bot: string, draft: VolumeHandle): Promise<string> {
    const { session } = await this.config.agents.runtime.upsertAgent(workerKey(this.config.publicUrl, bot), {
      definition: await this.definitionId(), subject: owner, context: { builder: "worker", bot }, name: "bot-worker",
    });
    await mountDraft(this.config.agents.runtime, session.id, { id: draft.id });
    return session.id;
  }

  /**
   * Whether a worker holds its bot, as camelRun says: it runs a task now, or has one queued. `handed`: when it was just
   * handed one (within STARTING_SECONDS), which holds it until camelRun shows that task's run, which may already have
   * ended. One camelRun no longer has holds nothing.
   */
  async busy(agent: string, handed?: Date): Promise<boolean> {
    return await this.tasks(agent, handed) > 0;
  }

  /**
   * How many tasks a worker has, as camelRun says: the one it runs and those queued behind it, or (just handed one, as
   * `busy`) at least that one.
   */
  async tasks(agent: string, handed?: Date): Promise<number> {
    try {
      const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(agent)}`, undefined, CALL_MS, "read the worker") as
        { busy?: boolean; queuedRuns?: number; requests?: Array<{ method?: string; startedAt?: number }> };
      const tasks = (found.busy === true ? 1 : 0) + Math.max(0, found.queuedRuns ?? 0);
      if (tasks > 0) return tasks;
      // A few seconds' leeway for the clocks of this database and camelRun.
      return handed && !(found.requests ?? []).some(request => request.method === "prompt" && (request.startedAt ?? 0) >= handed.getTime() - 5_000) ? 1 : 0;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return 0;
      throw error;
    }
  }

  /** Whether a worker holds the bot now (busy). */
  async holds(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query(
      `select agent, started_at, started_at > now() - make_interval(secs => $2) as starting from bot_workers where bot = $1 and started_at is not null`, [bot, STARTING_SECONDS]);
    return !!row && await this.busy(row.agent, row.starting ? row.started_at : undefined);
  }

  /** Stop the owner's worker `agent` (its running task, and those queued): a 404 for anyone else's. */
  async stop(owner: string, agent: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query("select bot from bot_workers where agent = $1 and owner = $2", [agent, owner]);
    if (!row) return false;
    await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, {}, CALL_MS, "stop the worker");
    return true;
  }

  /** A bot is being deleted: its worker goes, in camelRun and here. */
  async remove(bot: string) {
    const { rows: [row] } = await this.config.db.query("select agent from bot_workers where bot = $1", [bot]);
    if (!row) return;
    try { await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, CALL_MS, "delete the worker"); }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    await this.config.db.query("delete from bot_workers where bot = $1 and agent = $2", [bot, row.agent]);
  }
}
