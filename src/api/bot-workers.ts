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
 * into camel-builder's spend limit). Its tools are camel-builder's own server's (src/api/builder.ts), the ones about a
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

/** `names`' sections of a markdown guide (`## name` to the next `## `), in its order; a missing one is an error. */
export function guideSections(markdown: string, names: readonly string[]): string {
  const sections = markdown.split(/^(?=## )/m).filter(section => section.startsWith("## "));
  const kept = sections.filter(section => names.includes(section.slice(3, section.indexOf("\n")).trim()));
  if (kept.length !== names.length) throw new Error(`The guide lacks a section of ${names.join(", ")}`);
  return kept.join("").trimEnd();
}

/** What a worker is told: docs/bot-worker.md, then camel-builder's sections that are its too, then docs/bot-authoring.md. */
export const WORKER_INSTRUCTIONS = [
  readFileSync(new URL("../../docs/bot-worker.md", import.meta.url), "utf8"),
  guideSections(readFileSync(new URL("../../docs/builder.md", import.meta.url), "utf8"), WORKER_SECTIONS),
  readFileSync(new URL("../../docs/bot-authoring.md", import.meta.url), "utf8"),
].join("\n");

/** The builder tools a worker has: the ones about its draft, and nothing that releases, configures or asks. */
export const WORKER_TOOLS = ["read_sdk_reference", "check", "save", "preview", "preview_data", "preview_transcript", "logs", "versions", "read_version_file"] as const;

/** Workers live at once per person, at most: each takes one of the tenant's busy agents, and a share of the budget. */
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

/** How long a task just handed over counts as live before camelRun shows the worker busy (its run being started). */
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
    const { publicUrl, toolsUrl, model } = this.config;
    const body: DefinitionInput & { mcpServers: Array<NonNullable<DefinitionInput["mcpServers"]>[number]> } = {
      name: "camel-bot-worker",
      description: "Works on one of a person's camel-bots bots in the background, for their camel-builder",
      systemPrompt: WORKER_INSTRUCTIONS,
      fileTools: true,
      ...(model ? { model } : {}),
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

  /** Whether a worker runs a task now, or has one queued, as camelRun says; one camelRun no longer has does not. */
  async busy(agent: string): Promise<boolean> {
    try {
      const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(agent)}`, undefined, CALL_MS, "read the worker") as { busy?: boolean; queuedRuns?: number };
      return found.busy === true || (found.queuedRuns ?? 0) > 0;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  /** Whether a worker holds the bot now: it was just handed a task, or camelRun says it is busy. */
  async holds(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query(
      `select agent, started_at > now() - make_interval(secs => $2) as starting from bot_workers where bot = $1 and started_at is not null`, [bot, STARTING_SECONDS]);
    return !!row && (row.starting || await this.busy(row.agent));
  }

  /**
   * The worker's spend limit for a task: an even share (MAX_WORKERS) of what camel-builder (`builder`) may still spend
   * today. camelRun gives a background sub-agent all its parent has left, so workers started together could each spend
   * it; a share each keeps them within the day's budget together. Set afresh, it counts from zero.
   */
  async limitSpend(builder: string, worker: string) {
    const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(builder)}`, undefined, CALL_MS, "read camel-builder") as { spendLimit?: { usd: number; spent: number } | null };
    if (!found.spendLimit) return;
    const share = Math.max(0, Number(found.spendLimit.usd) - Number(found.spendLimit.spent)) / MAX_WORKERS;
    await this.config.call("PATCH", `/v1/agents/${encodeURIComponent(worker)}/configuration`, { spendLimit: { usd: Math.floor(share * 1e6) / 1e6 } }, CALL_MS, "set the worker's spend limit");
  }

  /** Stop the owner's worker `agent` (its running task, and those queued): a 404 for anyone else's. */
  async stop(owner: string, agent: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query("select bot from bot_workers where agent = $1 and owner = $2", [agent, owner]);
    if (!row) return false;
    await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, {}, CALL_MS, "stop the worker");
    return true;
  }

  /**
   * A browser token to watch the owner's worker `agent` (its events and history, read only), so the chat shows its steps
   * live wherever it runs; null for anyone else's.
   */
  async token(owner: string, agent: string, runtimeUrl: string): Promise<{ agentId: string; token: string; expiresAt: number; url: string } | null> {
    const { rows: [row] } = await this.config.db.query("select 1 from bot_workers where agent = $1 and owner = $2", [agent, owner]);
    if (!row) return null;
    const minted = await this.config.agents.runtime.browserToken(agent, { ttlSeconds: 900, scopes: ["events", "history"], redact: ["usage.cost"] });
    return { agentId: agent, token: minted.token, expiresAt: minted.expiresAt, url: minted.url ?? runtimeUrl };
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
