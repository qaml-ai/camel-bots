import { dailyAllowanceSql } from "./creator-sql.ts";
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { AgentRuntime, type Builtin, type CreateAgentOptions, type DefinitionInput } from "@camelai/run";
import { transaction } from "../db.ts";
import type { AgentSendOptions, AudioInput, BotAgentConfig, BotEvent, BotManifest, Snowflake, Transcript } from "../types.ts";
import { HostError, sendDepth } from "../discord/index.ts";
import { aiFiles, botDailyUsd, maskModel, modelIgnored, previewBudgetUsed, withTranscripts } from "./ai.ts";
import { CamelRun, CamelRunError, type CamelRunConfig, type RequestRecord } from "./camelrun.ts";
import { BuilderV2, type BuilderV2Tenant } from "./builder-v2.ts";
import { BUILDER_BUCKET, botBucket, botCreditNow, botSubject, creditError, creditRefused, noteCreditRefusal, type EndUserCredits } from "./credits.ts";
import { busyAgentLimit, opsEvent } from "../ops/events.ts";
import { EVENT_LIMITS } from "../runtime/index.ts";
import type { PreviewRuns } from "./preview-runs.ts";
import type { Versions } from "./versions.ts";
import { DATA_POLICY } from "./camelrun.ts";
import { limitHit } from "../ops/limit-hits.ts";

/** Limits on a bot's agents and their turns (docs/agents.md, "Limits and billing"). */
export const TURN_LIMITS = Object.freeze({
  /** Turns running or queued at once, across a bot's agents: spend is what its credit holds; this stops a loop. */
  perBot: 16,
  /** And across its previews' agents (their own, apart from the live bot's). */
  previewPerBot: 2,
  textCharacters: 16_000,
  keyCharacters: 64,
  /** camelRun agents a bot may have (one per name and key). */
  agentsPerBot: 1_000,
  /** And its previews (one per generation, name and key). */
  previewAgentsPerBot: 50,
  defaultMaxSeconds: 600,
  /** A turn's default budget: this share of the bot's daily one (a preview's: of camel-builder's), but a live bot's never under defaultBudgetUsd. */
  defaultBudgetShare: 0.25,
  /**
   * A live bot's turn may spend at least this much by default, whatever its free day: an owner's credits pay past the
   * free amount, so the free amount mustn't cap a turn. Over 3 weeks to 2026-11-03 the dearest of 67,509 turns cost
   * $0.60 and 99.9% cost under $0.16. Its day (camelRun's) still bounds a bot with no credits.
   */
  defaultBudgetUsd: 1,
  /** How long a node holds a turn it watches before another may take it. */
  leaseMs: 60_000,
  /**
   * A turn still running this long after it started (the longest maxSeconds, 1,800, and 10 minutes more) ends failed:
   * camelRun lost it, or can't be asked, and it would hold one of its bot's (or preview's) turns forever.
   */
  overdueMs: 40 * 60_000,
});

/** How often a bot's sends try again to move its agents onto the bots' model after camelRun refused it (followModel). */
const FOLLOW_RETRY_MS = 60_000;

/** What a bot is told when camelRun's own spending limit (the tenant's monthly cap), not its daily budget, stops a turn. */
export const SERVICE_LIMIT = "AI is unavailable right now: the AI service's spending limit has been reached";
export const dailyLimit = (_usd?: number) => `This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.`;

/** The post-deploy smoke's agent key (BotAgents.smoke): its own agent, apart from every key the bot uses. */
export const SMOKE_KEY = "camel-smoke";

/** camelRun refused one of a bot's agents' configuration (a model it does not know): its words, for the owner and camel-builder. */
export class AgentRefusedError extends HostError {
  constructor(message: string) {
    super(message);
    this.name = "AgentRefusedError";
  }
}

/**
 * camelRun refused a definition because the tenant has as many as it allows (issue #311): ours to fix, not the owner's
 * code. Its message is what the owner and camel-builder are told; the refusal is logged (agent_definition_limit) and
 * recorded for the watcher, which emails the team.
 */
export class DefinitionLimitError extends AgentRefusedError {
  constructor() {
    super("camel bots can't set up this bot's agents right now: the platform is at its limit for agent setups. This is on our side, not your code, and the team has been alerted; try publishing again later");
    this.name = "DefinitionLimitError";
  }
}
/** camelRun's refusal at the limit: 409 DEFINITIONS_LIMIT, or (before qaml-ai/run#187) a 400 in these words. */
const DEFINITION_LIMIT = /at most (\d+) definitions/;
const definitionLimit = (error: unknown) => (error as { code?: string }).code === "DEFINITIONS_LIMIT" || DEFINITION_LIMIT.test((error as Error).message);

/** Where a turn's answer streams in Discord (src/app/stream.ts). */
export interface StreamTarget {
  kind: "interaction" | "reply" | "channel";
  channel: Snowflake;
  /** reply: the message answered. */
  replyTo?: Snowflake;
  /** interaction: its response is private. */
  ephemeral?: boolean;
}

/** What the event's Discord host offers a stream: its interaction response, and which channels the bot may post in. */
export interface StreamHost {
  takeResponse(): { token: string; applicationId: Snowflake; ephemeral: boolean } | null;
  checkChannel(channel: unknown): Promise<Snowflake>;
}

export interface AgentsOptions {
  db: pg.Pool;
  camelRun: CamelRunConfig;
  versions: Versions;
  node: string;
  /** Each bot's AI budget per UTC day (camelRun's, shared with ctx.ai), but for an owner the team gave their own (botDailyUsd). */
  dailyUsd: number;
  /** Where camelRun reaches bots' tools (`<publicUrl>/agents/mcp/<bot>`); without it agents get no bot tools. */
  publicUrl?: string;
  /** `send`'s audio, transcribed and billed to the bot's day (ctx.transcribe's). */
  transcribe?: (bot: string, audio: AudioInput) => Promise<Transcript>;
  /** A preview's: billed to its owner's camel-builder budget. */
  previewTranscribe?: (owner: string, bot: string, audio: AudioInput) => Promise<Transcript>;
  /** A turn was started here: watch it now (src/app/turns.ts). */
  onStarted?: (turn: string) => void;
  /** The test channels' runs, which previews' turns stream into (src/app/preview-runs.ts). */
  runs?: PreviewRuns;
  /** Each person's camel-builder budget per UTC day, which previews' turns come out of (a turn's default is a share). */
  previewDailyUsd?: number;
  /** The model of every bot's agents (BOT_MODEL), whatever their manifests name; camelRun's default without it. */
  model?: string;
  /** The shared v2 tenant, used for any `agt_...` bot agent and (when `v2Agents` is on) new agent provisioning. */
  v2Tenant?: BuilderV2Tenant;
  /** Provision new bot/preview/voice agents directly on CamelRun v2 instead of v1 definitions/agents. */
  v2Agents?: boolean;
  /** Local Postgres end-user credits (when enabled, checked before starting turns). */
  credits?: EndUserCredits;
}

/** What the definitions sweep found (BotAgents.sweepDefinitions), and with `apply`, did. */
export interface DefinitionsSweep {
  /** camelRun's definitions for the tenant, and those a live bot's released agents use. */
  total: number;
  live: number;
  unused: Array<{ id: string; bot: string; name: string; why: "preview" | "not_in_manifest" | "bot_not_live" | "unrecorded"; inCamelRun: boolean }>;
  unknown: Array<{ id: string; name: string }>;
  deleted: number;
  failed: Array<{ id: string; error: string }>;
}

/** A preview's turn (bot_agent_turns.preview): whose budget, which test data and code, who ran it, and its run. */
export interface PreviewTurn {
  owner: string;
  generation: number;
  code: "saved" | "draft";
  actor: "person" | "builder";
  /** The test channel's run its answer streams into. */
  run: number;
}

/** Production's public URL: its definitions and agents have the plain keys. */
const PRODUCTION_URL = "https://bots.camelai.com";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** The environment's mark in camelRun keys: nothing for production, a hash of the public URL's host otherwise. */
function environment(publicUrl: string | undefined) {
  if (!publicUrl) return "local";
  const url = new URL(publicUrl);
  return url.origin === PRODUCTION_URL ? "" : sha(url.host).slice(0, 8);
}

export const toolsPath = (bot: string) => `/agents/mcp/${bot}`;

/**
 * A bot's tools' audience: the bot, in this environment, in camelRun's namespace for the tenant. Tokens name it rather
 * than a URL, so they stay valid when the app moves; a bot's token is never one another bot's tools (or another
 * environment's) accept.
 */
export function toolsAudience(tenant: string, bot: string, publicUrl: string | undefined) {
  const env = environment(publicUrl);
  return `urn:camelrun:${tenant}:cb-${bot}${env ? `-${env}` : ""}`;
}

/** What every bot agent is told before its bot's instructions. */
function preamble(botName: string, images: boolean) {
  return [
    `You are an agent of "${botName}", a Discord bot. People talk with you in Discord; each message says who sent it, and several people may share one conversation.`,
    "Write Discord markdown: no tables, headings of ### at most, short paragraphs and lists. Keep answers short (well under 1,500 characters) unless asked for more.",
    "Never claim to have done something a tool did not do.",
    ...(images ? ["To show an image you made with generate_image, present it with present_file: it is attached to your reply in Discord (10 at most, 20 MB each). Don't paste its path or link."] : []),
  ].join("\n");
}

/** camelRun's builtins for a bot agent's. */
const BUILTINS = { web: ["web_search", "web_fetch"], images: ["generate_image"] } satisfies Record<string, Builtin[]>;

/** A voice call's agent, as the call's realtime brain gets it: its id, optional v2 scoped token, the persona, and what it can do. */
export type VoiceAgent = { agent: string | null; agentToken?: string | null; instructions: string | null; abilities: string[] };

/** What a voice call's agent is told about the requests its voice sends. */
const VOICE_NOTE = "You also answer for the bot's voice in Discord voice calls: those requests say so. Do the work they need with your tools first, then answer in a few plain spoken sentences (no markdown, lists, links or emoji): your reply is read aloud.";

/** The `working` lines of an agent's tools, by name: what its streamed answer shows while one runs. None: undefined. */
export function toolWorking(manifest: BotManifest, config: BotAgentConfig): Record<string, string> | undefined {
  const lines = (manifest.tools ?? []).filter(tool => tool.working && (!config.tools || config.tools.includes(tool.name))).map(tool => [tool.name, tool.working!] as const);
  return lines.length ? Object.fromEntries(lines) : undefined;
}

/**
 * A voice call's agent (ask_agent): the bot's first declared agent with web search added, so a call can look things up
 * however the bot's text agents are set up; a bot without agents gets one that answers for it, with web search and its
 * tools. The persona is the agent's instructions (none for a bot without agents: the bot's name and description say
 * who it is). Its abilities are what the voice model is told the agent can do.
 */
export function voiceAgentConfig(manifest: BotManifest, botName: string, description: string | null): { name: string; config: BotAgentConfig; manifest: BotManifest; persona: string | null; abilities: string[] } {
  const [declared] = Object.keys(manifest.agents ?? {});
  const base: BotAgentConfig = declared ? manifest.agents![declared]! : {
    instructions: `You answer for ${botName}${description ? `: ${description}` : ""}. Be friendly and brief.`,
  };
  const name = declared ?? VOICE_AGENT;
  const config: BotAgentConfig = { ...base, builtins: [...new Set([...base.builtins ?? [], "web" as const])] };
  const tools = (manifest.tools ?? []).filter(tool => !config.tools || config.tools.includes(tool.name));
  const abilities = [
    "search the web and read pages (news, weather, prices, scores, anything current)",
    ...tools.slice(0, 20).map(tool => `${tool.name}: ${tool.description.replace(/\s+/g, " ").trim().slice(0, 160)}`),
    ...config.builtins!.includes("code") ? ["run code and do calculations"] : [],
    ...config.builtins!.includes("files") ? ["keep and read notes and files"] : [],
    "remember what was asked in this server's earlier calls",
  ];
  return { name, config, manifest: { ...manifest, agents: { ...manifest.agents, [name]: config } }, persona: declared ? base.instructions ?? null : null, abilities };
}
/** The voice agent's name for a bot without agents (bot_agents.name); a manifest agent's name never has a colon. */
const VOICE_AGENT = "voice:default";

/** The manifest agent `name` names (its only one, when null), and its configuration. */
function pickAgent(manifest: BotManifest, name: string | null): { name: string; config: BotAgentConfig; manifest: BotManifest } {
  const agents = manifest.agents ?? {};
  const names = Object.keys(agents);
  if (name === null) {
    if (names.length !== 1) throw new HostError(names.length ? `This bot has several agents (${names.join(", ")}): name one, ctx.agent(key, "${names[0]}")` : "This bot declares no agents: add them to manifest.agents");
    name = names[0];
  }
  const config = agents[name];
  if (!config) throw new HostError(`This bot has no agent "${name}"${names.length ? ` (it has ${names.join(", ")})` : ""}`);
  return { name, config, manifest };
}

/**
 * A bot's camelRun agents (docs/agents.md): its manifest agents' definitions (upserted and applied on release), the
 * agent of each (name, key) made on its first send, and turns started without waiting for them. Turns end in
 * src/app/turns.ts.
 */
export class BotAgents {
  readonly options: AgentsOptions;
  readonly runtime: AgentRuntime;
  readonly camelRun: CamelRun;
  private readonly env: string;
  /** The bots' model as bot_agent_definitions records it: "" for camelRun's default. */
  private readonly model: string;

  constructor(options: AgentsOptions) {
    this.options = options;
    this.runtime = new AgentRuntime({ apiKey: options.camelRun.apiKey, url: options.camelRun.url, ...(options.camelRun.fetch ? { fetch: options.camelRun.fetch } : {}) });
    const v2Tenant = options.v2Tenant;
    this.camelRun = new CamelRun({
      ...options.camelRun,
      ...(v2Tenant ? {
        builderV2: async agentId => agentId.startsWith("agt_")
          ? new BuilderV2({ ...v2Tenant, owner: "", agentId }, options.camelRun.fetch)
          : options.camelRun.builderV2?.(agentId),
      } : {}),
    });
    this.env = environment(options.publicUrl);
    this.model = options.model ?? "";
  }

  private tenantId?: Promise<string>;
  /** This app's camelRun tenant: the one its tools accept identity tokens from. */
  tenant(): Promise<string> {
    return this.tenantId ??= this.runtime.me().then(me => me.tenant).catch(error => { this.tenantId = undefined; throw error; });
  }

  /** The definition's key in camelRun: `cb-<bot>-<name>`, with the environment's mark outside production. */
  definitionKey(bot: string, name: string) {
    return `cb-${bot}-${name}${this.env ? `-${this.env}` : ""}`;
  }

  /** The agent's key in camelRun: the bot's id and a hash of the environment, the agent's name and the bot's key. */
  agentKey(bot: string, name: string, key: string) {
    return `cb-${bot}-${sha(JSON.stringify([this.env, name, key])).slice(0, 32)}`;
  }

  private definitionInput(bot: string, botName: string, name: string, config: BotAgentConfig, manifest: BotManifest, tenant: string): DefinitionInput {
    const builtins = new Set(config.builtins ?? []);
    const tools = (manifest.tools ?? []).filter(tool => !config.tools || config.tools.includes(tool.name));
    if (config.model) modelIgnored(bot, `agent:${name}`);
    return {
      name: `${botName}: ${name}`.slice(0, 100),
      systemPrompt: `${preamble(botName, builtins.has("images"))}\n\n${config.instructions}`,
      // The bots' model, never the manifest's (config.model is ignored), on OpenRouter hosts that may not train on it.
      ...(this.model ? { model: this.model } : {}),
      ...DATA_POLICY,
      ...(config.thinking ? { thinkingLevel: config.thinking } : {}),
      builtins: [...builtins.has("web") ? BUILTINS.web : [], ...builtins.has("images") ? BUILTINS.images : []],
      codeMode: builtins.has("code"),
      fileTools: builtins.has("files"),
      runLimits: {
        maxSeconds: config.limits?.maxSeconds ?? TURN_LIMITS.defaultMaxSeconds,
        // Omit it when unset so existing bots keep the same definition revision.
        ...(config.limits?.contextTokens !== undefined ? { contextTokens: config.limits.contextTokens } : {}),
      },
      mcpServers: tools.length && this.options.publicUrl ? [{
        name: "bot", url: new URL(toolsPath(bot), this.options.publicUrl).toString(), auth: { type: "runtime" as const },
        audience: toolsAudience(tenant, bot, this.options.publicUrl),
        allowTools: tools.map(tool => tool.name), exposure: builtins.has("code") ? "both" as const : "direct" as const,
        // A tool's event can run past its timeoutMs while it waits on the AI (EventClock), up to this and the time to answer.
        timeoutMs: EVENT_LIMITS.defaults.waitingWallMs + 10_000,
      }] : [],
    };
  }

  private v2AgentSetup(
    bot: string, botName: string, name: string, config: BotAgentConfig, manifest: BotManifest,
    subject: string, context: Record<string, unknown>, extraInstructions?: string,
  ): { setup: Record<string, unknown>; needsRepo: boolean } {
    const builtins = new Set(config.builtins ?? []);
    const tools = (manifest.tools ?? []).filter(tool => !config.tools || config.tools.includes(tool.name));
    if (config.model) modelIgnored(bot, `agent:${name}`);
    const v2Builtins = [
      ...(builtins.has("web") ? ["web_search", "web_fetch"] : []),
      ...(builtins.has("images") ? ["images"] : []),
      ...(builtins.has("files") ? ["files"] : []),
      ...(builtins.has("code") ? ["codemode"] : []),
    ];
    const baseInstructions = `${preamble(botName, builtins.has("images"))}\n\n${config.instructions}`;
    const instructions = extraInstructions ? `${baseInstructions}\n\n${extraInstructions}` : baseInstructions;
    return {
      needsRepo: builtins.has("files"),
      setup: {
        instructions,
        model: this.model || "azure/gpt-6.1-terra",
        spendLimitUsd: 0,
        builtins: v2Builtins,
        mcpServers: tools.length && this.options.publicUrl && this.options.v2Tenant ? [{
          name: "bot",
          url: new URL(toolsPath(bot), this.options.publicUrl).toString(),
          auth: { type: "runtime" as const },
          audience: toolsAudience(this.options.v2Tenant.tenantId, bot, this.options.publicUrl),
          allowTools: tools.map(tool => tool.name),
        }] : [],
        toolIdentity: { subject, context },
      },
    };
  }

  private async upsertV2Agent(key: string, prepared: { setup: Record<string, unknown>; needsRepo: boolean }): Promise<{ id: string; agentToken?: string }> {
    const tenant = this.options.v2Tenant!;
    if (prepared.needsRepo) {
      return BuilderV2.provisionWithToken(tenant, key, prepared.setup, this.options.camelRun.fetch);
    }
    const { id, agentToken } = await BuilderV2.upsertAgent(tenant, key, prepared.setup, this.options.camelRun.fetch);
    return { id, ...(typeof agentToken === "string" && agentToken ? { agentToken } : {}) };
  }

  /**
   * A release's agents in camelRun: each manifest agent's definition upserted (camelRun refuses a model it does not
   * know, and its message fails the release before anything changes). Returns what `apply` then applies.
   */
  async prepare(bot: string, botName: string, manifest: BotManifest): Promise<Array<{ name: string; id: string; revision: number }>> {
    if (this.options.v2Agents && this.options.v2Tenant) {
      return Object.keys(manifest.agents ?? {}).map(name => ({ name, id: "v2", revision: 1 }));
    }
    const prepared = [];
    const tenant = Object.keys(manifest.agents ?? {}).length ? await this.tenant() : "";
    for (const [name, config] of Object.entries(manifest.agents ?? {})) {
      let definition;
      try {
        definition = await this.runtime.upsertDefinition(this.definitionKey(bot, name), this.definitionInput(bot, botName, name, config, manifest, tenant));
      } catch (error) {
        throw await this.refused(error, bot, name);
      }
      prepared.push({ name, id: definition.id, revision: definition.revision });
    }
    return prepared;
  }

  /** What a refused upsert of a definition is thrown as: the tenant's limit as DefinitionLimitError, else camelRun's words. */
  private async refused(error: unknown, bot: string, name: string, preview?: string): Promise<AgentRefusedError> {
    const message = (error as Error).message;
    if (definitionLimit(error)) {
      const limit = Number(DEFINITION_LIMIT.exec(message)?.[1]) || null;
      console.error(JSON.stringify({ type: "agent_definition_limit", bot, name, ...(preview ? { preview } : {}), limit, error: message }));
      await opsEvent(this.options.db, "agent_definition_limit", bot, { name, limit, error: message.slice(0, 300) }, this.options.node).catch(() => undefined);
      return new DefinitionLimitError();
    }
    // The bots' model is never named to the bot or camel-builder.
    console.error(JSON.stringify({ type: "agent_definition_refused", bot, name, ...(preview ? { preview } : {}), error: message }));
    return new AgentRefusedError(`camelRun refused agent "${name}": ${maskModel(message, this.model)}`);
  }

  /**
   * After the release: record the definitions (and the model they were made with), and apply each new revision to the
   * bot's live agents of its name.
   */
  async apply(bot: string, prepared: Array<{ name: string; id: string; revision: number }>) {
    for (const { name, id, revision } of prepared) {
      const { rows } = await this.options.db.query("select definition_id, revision from bot_agent_definitions where bot = $1 and name = $2", [bot, name]);
      await this.options.db.query(`
        insert into bot_agent_definitions (bot, name, definition_id, revision, model) values ($1, $2, $3, $4, $5)
        on conflict (bot, name) do update set definition_id = excluded.definition_id, revision = excluded.revision, model = excluded.model,
          model_failed = null, model_failed_at = null`, [bot, name, id, revision, this.model]);
      if (id === "v2") {
        if (this.options.v2Tenant) {
          const version = await this.options.versions.releasedManifest(bot);
          const config = version?.manifest.agents?.[name];
          if (config) {
            const profile = await this.options.db.query("select name from discord_bots where bot = $1", [bot]);
            const botName = profile.rows[0]?.name ?? bot;
            const owner: string | undefined = (await this.options.db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner;
            const { rows: live } = await this.options.db.query<{ key: string; agent_id: string }>(
              "select key, agent_id from bot_agents where bot = $1 and name = $2 and agent_id like 'agt_%'", [bot, name]);
            for (const row of live) {
              const prepared = this.v2AgentSetup(bot, botName, name, config, version!.manifest, botSubject(bot, owner), { bot, agent: name, key: row.key });
              await this.upsertV2Agent(this.agentKey(bot, name, row.key), prepared).catch(error => {
                console.error(JSON.stringify({ type: "agent_v2_apply_failed", bot, name, agent: row.agent_id, error: (error as Error).message }));
              });
            }
          }
        }
        continue;
      }
      if (rows[0]?.definition_id === id && rows[0]?.revision === revision) continue;
      const agents = await this.options.db.query("select 1 from bot_agents where bot = $1 and name = $2 limit 1", [bot, name]);
      if (!agents.rowCount) continue;
      const applied = await this.runtime.updateDefinition(id, { revision, apply: "all" }).catch(error => {
        console.error(JSON.stringify({ type: "agent_definition_apply_failed", bot, name, error: (error as Error).message }));
        return null;
      });
      const failed = (applied?.applied ?? []).filter(result => result.status === "failed").length;
      console.log(JSON.stringify({ type: "agent_definition_applied", bot, name, revision, agents: applied?.applied?.length ?? 0, failed }));
    }
    await this.prune(bot, prepared.map(entry => entry.name));
  }

  /**
   * The bot's agents no longer in its released manifest (`kept`: the names it has): their definitions and agents go,
   * with their histories (issue #311: a tenant's definitions are few). Previews' are not touched. Failures are logged,
   * and tried again at the next release or definitions sweep.
   */
  private async prune(bot: string, kept: string[]) {
    const { db } = this.options;
    const { rows } = await db.query("select name, definition_id from bot_agent_definitions where bot = $1 and name not like 'preview:%' and not (name = any($2))", [bot, kept]);
    for (const { name, definition_id } of rows) {
      try {
        await this.removeAgentsNamed(bot, name);
        await this.deleteDefinition(definition_id);
        await db.query("delete from bot_agent_definitions where bot = $1 and name = $2", [bot, name]);
        console.log(JSON.stringify({ type: "agent_definition_deleted", bot, name, why: "not_in_manifest" }));
      } catch (error) {
        console.error(JSON.stringify({ type: "agent_definition_delete_failed", bot, name, error: (error as Error).message }));
      }
    }
  }

  private async removeAgentsNamed(bot: string, name: string) {
    const { db } = this.options;
    for (const { agent_id } of (await db.query("select agent_id from bot_agents where bot = $1 and name = $2", [bot, name])).rows) {
      console.log(JSON.stringify({ type: "agent_deleted", bot, agent: agent_id, why: "not_in_manifest" }));
      await this.camelRun.deleteAgent(agent_id).catch(error => { if ((error as CamelRunError).status !== 404) throw error; });
      await db.query("delete from bot_agents where agent_id = $1", [agent_id]);
    }
  }

  /** A definition gone from camelRun: already gone (or retired on v2) is fine. */
  private async deleteDefinition(id: string) {
    if (id === "v2" || this.options.v2Agents) return;
    await this.runtime.deleteDefinition(id).catch(error => {
      const status = (error as { status?: number }).status;
      if (status !== 404 && status !== 410) throw error;
    });
  }

  /**
   * The definitions sweep (issue #311; POST /ops/definitions, scripts/ops.ts definitions): the tenant's definitions
   * nothing uses, found, and with `apply` deleted. Unused: a preview's (previews' agents have their own configuration
   * now), an agent no longer in its bot's released manifest (its agents go too), a bot with no release or gone, and one
   * camelRun has for a bot's tools on this server that no bot records. Never camel-builder's, its workers' or the
   * triage agent's, another server's, or one changed in the last hour (a release may be making it). `unknown`: what
   * camelRun has that none of that accounts for, listed only.
   */
  async sweepDefinitions(options: { apply?: boolean; now?: number } = {}): Promise<DefinitionsSweep> {
    const { db, versions, publicUrl } = this.options;
    const now = options.now ?? Date.now();
    const definitions = await this.runtime.definitions();
    const byId = new Map(definitions.map(definition => [definition.id, definition]));
    const { rows: recorded } = await db.query("select bot, name, definition_id from bot_agent_definitions order by bot, name");
    const names = new Map<string, Set<string> | null>();
    const live = new Set<string>();
    const unused: DefinitionsSweep["unused"] = [];
    for (const row of recorded) {
      if (!names.has(row.bot)) {
        const released = await versions.releasedManifest(row.bot);
        const exists = (await db.query("select 1 from discord_bots where bot = $1", [row.bot])).rowCount;
        names.set(row.bot, released && exists ? new Set(Object.keys(released.manifest.agents ?? {})) : null);
      }
      const agents = names.get(row.bot);
      const why = row.name.startsWith("preview:") ? "preview" : !agents ? "bot_not_live" : !agents.has(row.name) ? "not_in_manifest" : null;
      if (!why) { live.add(row.definition_id); continue; }
      unused.push({ id: row.definition_id, bot: row.bot, name: row.name, why, inCamelRun: byId.has(row.definition_id) });
    }
    const listed = new Set(unused.map(entry => entry.id));
    const tools = publicUrl ? new URL("/agents/mcp/", publicUrl).toString() : null;
    const unknown: DefinitionsSweep["unknown"] = [];
    for (const definition of definitions) {
      if (live.has(definition.id) || listed.has(definition.id)) continue;
      const url = String((definition.mcpServers?.[0] as { url?: unknown } | undefined)?.url ?? "");
      const bot = tools && url.startsWith(tools) ? url.slice(tools.length).split("/")[0] : null;
      if (bot && now - definition.updatedAt > 3_600_000) unused.push({ id: definition.id, bot, name: definition.name, why: "unrecorded", inCamelRun: true });
      else unknown.push({ id: definition.id, name: definition.name });
    }
    let deleted = 0;
    const failed: DefinitionsSweep["failed"] = [];
    if (options.apply) {
      for (const entry of unused) {
        try {
          if (entry.why === "not_in_manifest" || entry.why === "bot_not_live") await this.removeAgentsNamed(entry.bot, entry.name);
          if (entry.inCamelRun) await this.deleteDefinition(entry.id);
          if (entry.why !== "unrecorded") await db.query("delete from bot_agent_definitions where bot = $1 and name = $2 and definition_id = $3", [entry.bot, entry.name, entry.id]);
          deleted++;
        } catch (error) {
          failed.push({ id: entry.id, error: (error as Error).message.slice(0, 200) });
        }
      }
      console.log(JSON.stringify({ type: "agent_definitions_swept", total: definitions.length, deleted, failed: failed.length }));
    }
    return { total: definitions.length, live: live.size, unused, unknown, deleted, failed };
  }

  /**
   * The bot's agents onto the bots' model when it changed (BOT_MODEL) since its release made them: its definitions made
   * again from its released manifest, and applied to its live agents, once, at its next send. Failing that, the turn
   * runs on the model it had, the failure is recorded on its definitions (model_failed), and its sends try again at most
   * once a minute (FOLLOW_RETRY_MS), not each.
   */
  private async followModel(bot: string, manifest: BotManifest) {
    const { db } = this.options;
    const names = Object.keys(manifest.agents ?? {});
    if (!names.length) return;
    const v2 = Boolean(this.options.v2Agents && this.options.v2Tenant);
    const { rowCount } = await db.query(`
      select 1 from bot_agent_definitions where bot = $1 and name = any($2) and model is distinct from $3
        and not (model_failed is not distinct from $3 and model_failed_at > now() - $4 * interval '1 millisecond')
      union all
      select 1 from bot_agents a where $5 and a.bot = $1 and a.name = any($2) and a.agent_id like 'agt_%'
        and not exists (select 1 from bot_agent_definitions d where d.bot = a.bot and d.name = a.name)
      limit 1`,
      [bot, names, this.model, FOLLOW_RETRY_MS, v2]);
    if (!rowCount) return;
    try {
      const profile = await db.query("select name from discord_bots where bot = $1", [bot]);
      await this.apply(bot, await this.prepare(bot, profile.rows[0]?.name ?? bot, manifest));
      console.log(JSON.stringify({ type: "agent_model_followed", bot }));
    } catch (error) {
      await db.query("update bot_agent_definitions set model_failed = $3, model_failed_at = now() where bot = $1 and name = any($2) and model is distinct from $3",
        [bot, names, this.model]);
      console.error(JSON.stringify({ type: "agent_model_follow_failed", bot, error: (error as Error).message }));
    }
  }

  /** The manifest agent `name` names (its only one, when null) and its configuration in the released version. */
  private async declared(bot: string, name: string | null): Promise<{ name: string; config: BotAgentConfig; manifest: BotManifest }> {
    const version = await this.options.versions.releasedManifest(bot);
    return pickAgent(version?.manifest ?? {}, name);
  }

  private checkKey(key: string) {
    if (!key || key.length > TURN_LIMITS.keyCharacters) throw new HostError(`An agent's key is 1-${TURN_LIMITS.keyCharacters} characters`);
  }

  /**
   * What every send is checked for: some text, audio or images, the text's length, the key, `data`, and its images
   * within ctx.ai's limits: what it returns, as the message's files.
   */
  private checkSend(request: { text: string; key: string; options: AgentSendOptions }) {
    const { key, options } = request;
    if (!request.text.trim() && !options.audio?.length && !options.images?.length) throw new HostError("send needs some text, audio or images");
    if (request.text.length > TURN_LIMITS.textCharacters) throw new HostError(`send takes at most ${TURN_LIMITS.textCharacters} characters`);
    this.checkKey(key);
    if (options.data && (Object.keys(options.data).length > 8 || Object.entries(options.data).some(([k, v]) => k.length > 64 || v.length > 512))) {
      throw new HostError("data has at most 8 keys of 64 characters, with values of at most 512");
    }
    return aiFiles(options.images ?? [], "send");
  }

  /** Where a send's answer streams, and the interaction response it takes over, if any. */
  private async streamTarget(event: BotEvent, options: AgentSendOptions, stream: StreamHost | undefined) {
    let target: StreamTarget | undefined;
    let interaction: { token: string; applicationId: Snowflake } | undefined;
    if (options.stream) {
      if (!stream) throw new HostError("This event cannot stream to Discord");
      if (options.stream !== true) target = { kind: "channel", channel: await stream.checkChannel(options.stream.channel) };
      else if (event.kind === "message") target = { kind: "reply", channel: event.channel, replyTo: event.message.id };
      else {
        const response = stream.takeResponse();
        if (response) {
          target = { kind: "interaction", channel: event.channel!, ...(response.ephemeral ? { ephemeral: true } : {}) };
          interaction = { token: response.token, applicationId: response.applicationId };
        } else if (event.channel) target = { kind: "channel", channel: event.channel };
        else throw new HostError("This event has no channel to stream into: send({ stream: { channel } })");
      }
    }
    return { target, interaction };
  }

  /** The transcripts of a send's audio, ahead of its text (heard before the turn is recorded). */
  private async heard(bot: string, text: string, audio: AudioInput[], transcribe = this.options.transcribe) {
    if (!audio.length) return text;
    if (!transcribe) throw new HostError("Transcription is not set up on this server");
    const heard = [];
    for (const entry of audio) heard.push({ audio: entry, transcript: await transcribe(bot, entry) });
    return withTranscripts(text, heard);
  }

  /**
   * Record a turn (leased to this node, so whatever happens next some node finds it and ends it), then start it in
   * camelRun; undone when camelRun refuses it. At most `limit` of the bot's turns of its kind (live or preview) run.
   */
  private async start(turn: {
    bot: string; name: string; key: string; agentId: string; origin: { guild: Snowflake | null; channel: Snowflake | null; user: { id: string; name: string } | null };
    data: Record<string, string>; target?: StreamTarget; interaction?: { token: string; applicationId: Snowflake }; budget: number; text: string;
    files: ReturnType<typeof aiFiles>; preview?: PreviewTurn; onRefused?: (status: number | undefined) => Promise<void>;
    /** The end user's bucket the turn spends from (src/app/credits.ts), and what to say when camelRun refuses it for that credit. */
    credit: { bucket: string; used: string; since?: number };
    /** The chain depth of its messages, when a bot's message started it (src/discord/hear-bots.ts). */
    chain?: number;
    /** Its tools' own lines for while they run (toolWorking), kept with its stream. */
    working?: Record<string, string>;
  }): Promise<string> {
    const { db } = this.options;
    const { bot, name, key, agentId, origin, target, interaction, files, preview } = turn;
    const id = `t${randomBytes(12).toString("hex")}`;
    const spend = Math.max(0.000001, Math.round(turn.budget * 1e6) / 1e6);
    const limit = preview ? TURN_LIMITS.previewPerBot : TURN_LIMITS.perBot;
    const busy = await transaction(db, async sql => {
      // One send at a time per bot here, so two at once cannot both take the last turn.
      await sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-turns:' || $1))", [bot]);
      const { rows } = await sql.query("select count(*)::int as n from bot_agent_turns where bot = $1 and state = 'running' and (preview is null) = $2", [bot, !preview]);
      if (rows[0].n >= limit) return true;
      await sql.query(`
        insert into bot_agent_turns (id, bot, name, key, agent_id, state, guild, channel, user_id, user_name, data, stream, interaction_token, interaction_app, budget_usd, lease_node, lease_until, preview, speak, chain)
        values ($1, $2, $3, $4, $5, 'running', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now() + $16 * interval '1 millisecond', $17, $18, $19)`,
        [id, bot, name, key, agentId, origin.guild, origin.channel, origin.user?.id ?? null, origin.user?.name ?? null, JSON.stringify(turn.data),
          target ? JSON.stringify({ target, messages: [], ...(turn.working ? { working: turn.working } : {}) }) : null, interaction?.token ?? null, interaction?.applicationId ?? null, spend, this.options.node, TURN_LIMITS.leaseMs,
          preview ? JSON.stringify(preview) : null, false, turn.chain && turn.chain > 1 ? turn.chain : null]);
      return false;
    });
    if (busy) {
      limitHit(preview ? "preview_turns" : "agent_turns", bot, null, limit);
      throw new HostError(`This ${preview ? "preview" : "bot"} has ${limit} agent turns running; try again when one ends`);
    }

    // Pictures alone go with a few neutral words: camelRun refuses files without text, unless it transcribed audio among
    // them. A stopgap until it takes image-only prompts.
    const text = turn.text.trim() || !files.length ? turn.text : files.length === 1 ? "(sent a picture)" : `(sent ${files.length} pictures)`;
    // Its images are the message's files: camelRun keeps them in the agent's workspace, and its history refers to them.
    const prompt = {
      text, requestId: id, spendLimit: { usd: spend }, metadata: { bot, turn: id }, bucket: turn.credit.bucket,
      ...(origin.user ? { from: { id: origin.user.id, name: origin.user.name } } : {}), ...(files.length ? { files } : {}),
    };
    try {
      await this.camelRun.prompt(agentId, prompt);
    } catch (error) {
      await db.query("delete from bot_agent_turns where id = $1", [id]);
      const status = (error as CamelRunError).status;
      console.error(JSON.stringify({ type: "agent_send_failed", bot, name, preview: !!preview, status, code: (error as CamelRunError).code, error: (error as Error).message }));
      if (busyAgentLimit(error)) await opsEvent(db, "busy_agent_limit", bot, { where: preview ? "preview" : "bot" }, this.options.node).catch(() => undefined);
      await turn.onRefused?.(status);
      if (creditRefused(error)) {
        if (turn.credit.since !== undefined) await noteCreditRefusal(db, bot, turn.credit.since, error);
        limitHit(turn.credit.bucket === BUILDER_BUCKET ? "builder_budget" : "ai_budget", bot, null);
        throw new HostError(turn.credit.used, "day");
      }
      if (status === 402) throw new HostError(SERVICE_LIMIT);
      if (status === 429) throw new HostError("The AI service is busy; try again in a moment");
      // camelRun's own words for images it won't take: a link it can't fetch (400), files over its size limits (413).
      if (files.length && (status === 400 || status === 413 || status === 415)) throw new HostError(`The agent could not start: ${maskModel((error as Error).message, this.model)}`);
      throw new HostError(status === 404 ? "The agent was gone; send again to start it over" : "The agent could not start; try again");
    }
    this.options.onStarted?.(id);
    return id;
  }

  /**
   * The agent a realtime voice call in `guild` asks (camelRun's ask_agent), keyed by the server (`voice-<guild>`): the
   * bot's first declared agent with web search added (voiceAgentConfig), or, for a bot without agents, one that answers
   * for it with web search and its tools. Its configuration is its own (no definition), set again at each call, so it
   * follows the released code. With its instructions (the call's persona) and what it can do (said to the voice model).
   */
  async voiceAgent(bot: string, guild: Snowflake): Promise<VoiceAgent> {
    const { db } = this.options;
    const manifest = (await this.options.versions.releasedManifest(bot))?.manifest ?? {};
    const { rows: [row] } = await db.query<{ name: string; description: string | null }>("select name, description from discord_bots where bot = $1", [bot]);
    const botName = row?.name ?? bot;
    const voice = voiceAgentConfig(manifest, botName, row?.description ?? null);
    const key = `voice-${guild}`;
    const known = await db.query("select agent_id from bot_agents where bot = $1 and name = $2 and key = $3", [bot, voice.name, key]);
    if (!known.rows[0]) {
      const count = await db.query("select count(*)::int as n from bot_agents where bot = $1", [bot]);
      if (count.rows[0].n >= TURN_LIMITS.agentsPerBot) {
        limitHit("agents", bot, null, TURN_LIMITS.agentsPerBot);
        throw new HostError(`This bot has ${TURN_LIMITS.agentsPerBot} agents; reset some (agent.reset()) or reuse their keys`);
      }
    }
    const owner: string | undefined = (await db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner;
    let sessionId: string;
    let agentToken: string | undefined;
    if (this.options.v2Agents && this.options.v2Tenant) {
      const prepared = this.v2AgentSetup(bot, botName, voice.name, voice.config, voice.manifest, botSubject(bot, owner), { bot, agent: voice.name, key }, VOICE_NOTE);
      const provisioned = await this.upsertV2Agent(this.agentKey(bot, voice.name, `voice-inline:${guild}`), prepared);
      sessionId = provisioned.id;
      agentToken = provisioned.agentToken;
    } else {
      const tenant = await this.tenant();
      const { name: _name, ...configuration } = this.definitionInput(bot, botName, voice.name, voice.config, voice.manifest, tenant);
      // Its camelRun key is not the one an agent made from the definition had: an agent's definition cannot change.
      const { session } = await this.runtime.upsertAgent(this.agentKey(bot, voice.name, `voice-inline:${guild}`), {
        ...configuration as Omit<CreateAgentOptions, "subject">, systemPrompt: `${configuration.systemPrompt}\n\n${VOICE_NOTE}`,
        subject: botSubject(bot, owner), context: { bot, agent: voice.name, key }, name: `${bot}/${voice.name}/${key}`.slice(0, 100), bucket: botBucket(bot),
      });
      sessionId = session.id;
    }
    await db.query(`
      insert into bot_agents (bot, name, key, agent_id) values ($1, $2, $3, $4)
      on conflict (bot, name, key) do update set agent_id = excluded.agent_id, last_used_at = now()`, [bot, voice.name, key, sessionId]);
    // One made from the agent's definition before: replaced by this one.
    const before = known.rows[0]?.agent_id;
    if (before && before !== sessionId) {
      console.log(JSON.stringify({ type: "agent_deleted", bot, agent: before, why: "voice_inline" }));
      await this.camelRun.deleteAgent(before).catch(() => undefined);
    }
    return { agent: sessionId, ...(agentToken ? { agentToken } : {}), instructions: voice.persona, abilities: voice.abilities };
  }

  /**
   * A live voice test's agent (its realtime brain's ask_agent): as a call's (voiceAgent), from the tested code, as a
   * preview agent on the owner's camel-builder day, keyed `voice-test`.
   */
  async previewVoiceAgent(bot: string, manifest: BotManifest, preview: { generation: number; code: "saved" | "draft" }): Promise<VoiceAgent> {
    const { rows: [row] } = await this.options.db.query<{ name: string; description: string | null }>("select name, description from discord_bots where bot = $1", [bot]);
    const botName = row?.name ?? bot;
    const voice = voiceAgentConfig(manifest, botName, row?.description ?? null);
    const { id, agentToken } = await this.previewAgentWithToken(bot, botName, preview, voice.name, "voice-test", voice.manifest);
    return { agent: id, ...(agentToken ? { agentToken } : {}), instructions: voice.persona, abilities: voice.abilities };
  }

  /** The bot's agent for (name, key), made in camelRun on first use from the bot's definition. */
  private async agentFor(bot: string, name: string, key: string, manifest: BotManifest): Promise<string> {
    const { db } = this.options;
    const known = await db.query("update bot_agents set last_used_at = now() where bot = $1 and name = $2 and key = $3 returning agent_id", [bot, name, key]);
    if (known.rows[0]) return known.rows[0].agent_id;
    const count = await db.query("select count(*)::int as n from bot_agents where bot = $1", [bot]);
    if (count.rows[0].n >= TURN_LIMITS.agentsPerBot) {
      limitHit("agents", bot, null, TURN_LIMITS.agentsPerBot);
      throw new HostError(`This bot has ${TURN_LIMITS.agentsPerBot} agents; reset some (agent.reset()) or reuse their keys`);
    }
    if (this.options.v2Agents && this.options.v2Tenant) {
      const config = manifest.agents![name];
      const profile = await db.query("select name from discord_bots where bot = $1", [bot]);
      const botName = profile.rows[0]?.name ?? bot;
      const owner: string | undefined = (await db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner;
      const prepared = this.v2AgentSetup(bot, botName, name, config, manifest, botSubject(bot, owner), { bot, agent: name, key });
      const { id: agentId } = await this.upsertV2Agent(this.agentKey(bot, name, key), prepared);
      await db.query(`
        insert into bot_agents (bot, name, key, agent_id) values ($1, $2, $3, $4)
        on conflict (bot, name, key) do update set agent_id = excluded.agent_id, last_used_at = now()`, [bot, name, key, agentId]);
      return agentId;
    }
    let definition = (await db.query("select definition_id from bot_agent_definitions where bot = $1 and name = $2", [bot, name])).rows[0]?.definition_id;
    if (!definition) {
      // Released before its agents were set up (or their setup failed then): set them up now.
      const profile = await db.query("select name from discord_bots where bot = $1", [bot]);
      const prepared = await this.prepare(bot, profile.rows[0]?.name ?? bot, manifest);
      await this.apply(bot, prepared);
      definition = prepared.find(entry => entry.name === name)?.id;
    }
    const owner: string | undefined = (await db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner;
    // Its bucket is set as it is made, not per message: runs camelRun starts itself (a queued run, a sub-agent's result,
    // an answered card) spend from the agent's bucket, and `default` has no allowance.
    const { session } = await this.runtime.upsertAgent(this.agentKey(bot, name, key), {
      definition, subject: botSubject(bot, owner), context: { bot, agent: name, key }, name: `${bot}/${name}/${key}`.slice(0, 100),
      bucket: botBucket(bot),
    });
    await db.query(`
      insert into bot_agents (bot, name, key, agent_id) values ($1, $2, $3, $4)
      on conflict (bot, name, key) do update set agent_id = excluded.agent_id, last_used_at = now()`, [bot, name, key, session.id]);
    return session.id;
  }

  /**
   * `agent.send`: start a turn and return its id once camelRun has accepted it. Everything the bot can be refused (its
   * budget, its turns, its agent's name, the text and images) is checked first; the turn is recorded (leased to this
   * node) before camelRun is asked, so whatever happens next some node finds it and ends it.
   */
  async send(request: {
    bot: string; event: BotEvent; name: string | null; key: string; text: string; options: AgentSendOptions; stream?: StreamHost;
  }): Promise<{ turn: string }> {
    const { db } = this.options;
    const { bot, event, key, options } = request;
    const files = this.checkSend(request);
    const { name, config, manifest } = await this.declared(bot, request.name);
    // camelRun keeps the day (src/app/credits.ts): the turn is refused at its start, or stopped, at the line.
    const [dailyUsd, { credit, out, since }] = await Promise.all([botDailyUsd(db, bot, this.options.dailyUsd), botCreditNow(db, bot)]);
    // Refused for credit today, its owner's credit unchanged since (bot_credit_out): refused here as camelRun would.
    if (out) {
      limitHit("ai_budget", bot, null);
      throw new HostError(dailyLimit(dailyUsd), "day");
    }
    let creditCap = Number.POSITIVE_INFINITY;
    if (this.options.credits?.isLocal) {
      const rem = await this.options.credits.remaining(credit.subject, credit.bucket);
      if (!rem.allowed) {
        await noteCreditRefusal(db, bot, since, creditError(rem.refusal!));
        limitHit("ai_budget", bot, null);
        throw new HostError(dailyLimit(dailyUsd), "day");
      }
      if (rem.enabled) creditCap = this.options.credits.gptSpendLimitUsd(rem.rawUsd);
    }
    const budget = Math.min(options.maxUsd ?? config.limits?.maxUsd ?? Math.max(TURN_LIMITS.defaultBudgetUsd, dailyUsd * TURN_LIMITS.defaultBudgetShare), config.limits?.maxUsd ?? Infinity, creditCap);
    // In a DM the turn is the person's in it: `user` names a speaker elsewhere (in a voice channel, say), never someone
    // else in a DM, where its owner's DMs may carry what others' may not (docs/operations/camel-app-rules.md).
    const inDm = !event.guild && !!event.channel;
    const origin = { guild: event.guild ?? null, channel: event.channel ?? null, user: (inDm ? event.user : options.user ?? event.user) ?? null };
    const { target, interaction } = await this.streamTarget(event, options, request.stream);
    await this.followModel(bot, manifest);
    const agentId = await this.agentFor(bot, name, key, manifest);
    const text = await this.heard(bot, request.text, options.audio ?? []);
    const turn = await this.start({
      bot, name, key, agentId, origin, data: options.data ?? {}, ...(target ? { target } : {}), ...(interaction ? { interaction } : {}), budget, text, files,
      credit: { bucket: botBucket(bot), used: dailyLimit(dailyUsd), since }, chain: sendDepth(event), working: toolWorking(manifest, config),
      onRefused: async status => { if (status === 404) await db.query("delete from bot_agents where bot = $1 and name = $2 and key = $3", [bot, name, key]); },
    });
    return { turn };
  }

  /**
   * Why the post-deploy smoke can't run on `bot` (src/ops/smoke.ts), or null when it can: it has no released version
   * (deleted, or never published), or that version declares no agents. A setting to fix, not a failure of bots' AI.
   */
  async smokeUnusable(bot: string): Promise<string | null> {
    const version = await this.options.versions.releasedManifest(bot);
    if (!version) return `SMOKE_BOT ${bot} has no released version (deleted, or never published)`;
    if (!Object.keys(version.manifest?.agents ?? {}).length) return `SMOKE_BOT ${bot}'s released version ${version.version} declares no agents`;
    return null;
  }

  /**
   * The post-deploy smoke's agent turn (src/ops/smoke.ts): one real turn of `bot`'s first agent on camelRun, as `send`
   * starts one (its agent, its owner as subject, the bot's bucket, a turn's spend limit), but on
   * its own key (SMOKE_KEY) and never recorded as the bot's turn, so nothing is delivered to the bot or posted to
   * Discord. Waits for its record to settle, up to `timeoutMs`: ok when it ended with a reply and no error.
   */
  async smoke(bot: string, timeoutMs = 120_000): Promise<{ ok: boolean; error?: string; code?: string; ms: number; costUsd: number }> {
    const started = Date.now();
    const { name, manifest } = await this.declared(bot, null).catch(async () => {
      // A bot with several agents: its first.
      const version = await this.options.versions.releasedManifest(bot);
      return pickAgent(version?.manifest ?? {}, Object.keys(version?.manifest?.agents ?? {})[0] ?? null);
    });
    await this.followModel(bot, manifest);
    const agentId = await this.agentFor(bot, name, SMOKE_KEY, manifest);
    const id = `smoke_${randomBytes(12).toString("hex")}`;
    try {
      await this.camelRun.prompt(agentId, {
        text: "This is an automated health check. Reply with the single word OK. Do not call any tools.", requestId: id,
        spendLimit: { usd: 0.05 }, metadata: { bot, smoke: "1" }, bucket: botBucket(bot),
      });
    } catch (error) {
      const { status, code } = error as CamelRunError;
      return { ok: false, error: `camelRun refused the prompt (${status ?? "no status"}${code ? ` ${code}` : ""}): ${(error as Error).message}`.slice(0, 300), ms: Date.now() - started, costUsd: 0 };
    }
    let record: RequestRecord | undefined;
    while (Date.now() - started < timeoutMs) {
      record = await this.camelRun.request(agentId, id, 10).catch(() => undefined);
      if (record && record.state !== "running") break;
    }
    const result = record?.outcome?.result;
    const costUsd = Number(result?.usage?.costUsd ?? 0) + Number(result?.usage?.subagentCostUsd ?? 0);
    const ms = Date.now() - started;
    if (!record || record.state === "running") return { ok: false, error: `the turn did not end in ${Math.round(timeoutMs / 1000)} s`, ms, costUsd };
    const error = record.outcome?.error ?? result?.error ?? (result?.reply?.trim() ? undefined : "it ended with no reply");
    return error ? { ok: false, error: String(error).slice(0, 300), ...(result?.code ? { code: result.code } : {}), ms, costUsd } : { ok: true, ms, costUsd };
  }

  /**
   * A preview's `agent.send` (docs/agents.md, "In the test channel"): a real turn on the preview's own agent for (name,
   * key), from the previewed code's `manifest`, never the live bot's. Its answer streams into a new run of the test
   * channel, which the bot's `agent` handler (on the same code and test data) finishes; it costs the owner's
   * camel-builder budget, not the bot's.
   */
  async sendPreview(request: {
    bot: string; manifest: BotManifest; preview: Omit<PreviewTurn, "run">;
    event: BotEvent; name: string | null; key: string; text: string; options: AgentSendOptions; stream?: StreamHost;
  }): Promise<{ turn: string; agent: string }> {
    const { runs } = this.options;
    if (!runs) throw new HostError("Agents in previews are not set up on this server");
    const { bot, event, key, options, preview } = request;
    const files = this.checkSend(request);
    const { name, config, manifest } = pickAgent(request.manifest, request.name);
    // camelRun keeps the owner's camel-builder day (bucket "builder").
    const { rows: [allowance] } = await this.options.db.query(`select ${dailyAllowanceSql("u", "$2", "builder")} as usd from users u where u.id=$1`,
      [preview.owner, this.options.previewDailyUsd ?? this.options.dailyUsd]);
    const daily = Number(allowance?.usd ?? this.options.previewDailyUsd ?? this.options.dailyUsd);
    let previewCreditCap = Number.POSITIVE_INFINITY;
    if (this.options.credits?.isLocal) {
      const rem = await this.options.credits.remaining(preview.owner, BUILDER_BUCKET);
      if (!rem.allowed) {
        limitHit("builder_budget", bot, null);
        throw new HostError(previewBudgetUsed(daily), "day");
      }
      if (rem.enabled) previewCreditCap = this.options.credits.gptSpendLimitUsd(rem.rawUsd);
    }
    const share = daily * TURN_LIMITS.defaultBudgetShare;
    const budget = Math.min(options.maxUsd ?? config.limits?.maxUsd ?? share, config.limits?.maxUsd ?? Infinity, previewCreditCap);
    const origin = { guild: event.guild ?? null, channel: event.channel ?? null, user: options.user ?? event.user ?? null };
    const { target, interaction } = await this.streamTarget(event, options, request.stream);
    const botName = (await this.options.db.query("select name from discord_bots where bot = $1", [bot])).rows[0]?.name ?? bot;
    const agentId = await this.previewAgentFor(bot, botName, preview, name, key, manifest);
    const text = await this.heard(bot, request.text, options.audio ?? [], this.options.previewTranscribe && (( _bot, audio) => this.options.previewTranscribe!(preview.owner, bot, audio)));
    // The answer's run: shown at once, as the agent working.
    const run = await runs.start({ bot, owner: preview.owner, actor: preview.actor, code: preview.code, request: { kind: "agent", agent: name, key } });
    try {
      const turn = await this.start({
        bot, name, key, agentId, origin, data: options.data ?? {}, ...(target ? { target } : {}), ...(interaction ? { interaction } : {}), budget, text, files,
        preview: { ...preview, run },
        credit: { bucket: BUILDER_BUCKET, used: previewBudgetUsed(daily) }, working: toolWorking(manifest, config),
        onRefused: async status => { if (status === 404) await this.options.db.query("delete from preview_agents where agent_id = $1", [agentId]); },
      });
      await this.options.db.query("update preview_runs set request = request || jsonb_build_object('turn', $3::text) where bot = $1 and seq = $2", [bot, run, turn]);
      return { turn, agent: name };
    } catch (error) {
      await runs.finish(bot, run, { ok: false, reason: "agent", error: (error as Error).message, wallMs: 0, logs: [] }, []).catch(() => undefined);
      throw error;
    }
  }

  /**
   * A preview's agent for (name, key) in its test data's generation: made in camelRun on first use from the previewed
   * code's configuration, and set to it again on every send, so it follows the code, with the tools it may call
   * recorded. Its configuration is its own, not a definition's: a tenant's definitions are few (issue #311), and a
   * preview's agents are few and short-lived.
   */
  private async previewAgentFor(bot: string, botName: string, preview: Omit<PreviewTurn, "run" | "owner" | "actor">, name: string, key: string, manifest: BotManifest): Promise<string> {
    return (await this.previewAgentWithToken(bot, botName, preview, name, key, manifest)).id;
  }

  private async previewAgentWithToken(bot: string, botName: string, preview: Omit<PreviewTurn, "run" | "owner" | "actor">, name: string, key: string, manifest: BotManifest): Promise<{ id: string; agentToken?: string }> {
    const { db } = this.options;
    const { generation, code } = preview;
    const config = manifest.agents![name];
    const tools = (manifest.tools ?? []).filter(tool => !config.tools || config.tools.includes(tool.name));
    const known = await db.query("select agent_id from preview_agents where bot = $1 and generation = $2 and code = $3 and name = $4 and key = $5", [bot, generation, code, name, key]);
    if (!known.rows[0]) {
      const count = await db.query("select count(*)::int as n from preview_agents where bot = $1", [bot]);
      if (count.rows[0].n >= TURN_LIMITS.previewAgentsPerBot) {
        limitHit("preview_agents", bot, null, TURN_LIMITS.previewAgentsPerBot);
        throw new HostError(`This bot's previews have ${TURN_LIMITS.previewAgentsPerBot} agents; reset the test data or reuse their keys`);
      }
    }
    const owner: string | undefined = (await db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner;
    let sessionId: string;
    let agentToken: string | undefined;
    if (this.options.v2Agents && this.options.v2Tenant) {
      const prepared = this.v2AgentSetup(bot, botName, name, config, manifest, botSubject(bot, owner), { bot, agent: name, key, preview: generation, code });
      const provisioned = await this.upsertV2Agent(this.agentKey(bot, name, `preview-inline:${generation}:${code}:${key}`), prepared).catch(async error => {
        const status = (error as { status?: number }).status ?? 0;
        throw status >= 400 && status < 500 && status !== 429 ? await this.refused(error, bot, name, code) : error;
      });
      sessionId = provisioned.id;
      agentToken = provisioned.agentToken;
    } else {
      const tenant = await this.tenant();
      const { name: _name, ...configuration } = this.definitionInput(bot, botName, name, config, manifest, tenant);
      // A preview's runs spend from its owner's camel-builder day, set as it is made (as agentFor's). Its key is not the
      // one agents made from a preview definition had: an agent's definition cannot change.
      const { session } = await this.runtime.upsertAgent(this.agentKey(bot, name, `preview-inline:${generation}:${code}:${key}`), {
        ...configuration as Omit<CreateAgentOptions, "subject">, subject: botSubject(bot, owner), context: { bot, agent: name, key, preview: generation, code },
        name: `${bot}/preview/${name}/${key}`.slice(0, 100), bucket: BUILDER_BUCKET,
      }).catch(async error => {
        // camelRun's words for a configuration it refuses (a model it does not know), as a definition's.
        const status = (error as { status?: number }).status ?? 0;
        throw status >= 400 && status < 500 && status !== 429 ? await this.refused(error, bot, name, code) : error;
      });
      sessionId = session.id;
    }
    await db.query(`
      insert into preview_agents (bot, generation, code, name, key, agent_id, tools) values ($1, $2, $3, $4, $5, $6, $7)
      on conflict (bot, generation, code, name, key) do update set agent_id = excluded.agent_id, tools = excluded.tools, last_used_at = now()`,
      [bot, generation, code, name, key, sessionId, JSON.stringify(tools)]);
    // One made from a preview definition before: replaced by this one.
    const before = known.rows[0]?.agent_id;
    if (before && before !== sessionId) {
      console.log(JSON.stringify({ type: "agent_deleted", bot, agent: before, why: "preview_inline" }));
      await this.camelRun.deleteAgent(before).catch(() => undefined);
    }
    return { id: sessionId, ...(agentToken ? { agentToken } : {}) };
  }

  /** A preview's agent.stop and agent.reset: on its own agent for (name, key). */
  async stopPreview(bot: string, preview: { generation: number; code: string }, manifest: BotManifest, name: string | null, key: string) {
    this.checkKey(key);
    const resolved = pickAgent(manifest, name).name;
    const { rows } = await this.options.db.query("select agent_id from preview_agents where bot = $1 and generation = $2 and code = $3 and name = $4 and key = $5", [bot, preview.generation, preview.code, resolved, key]);
    if (rows[0]) await this.camelRun.abort(rows[0].agent_id);
  }

  async resetPreviewAgent(bot: string, preview: { generation: number; code: string }, manifest: BotManifest, name: string | null, key: string) {
    this.checkKey(key);
    const resolved = name ?? pickAgent(manifest, null).name;
    const { rows } = await this.options.db.query("delete from preview_agents where bot = $1 and generation = $2 and code = $3 and name = $4 and key = $5 returning agent_id", [bot, preview.generation, preview.code, resolved, key]);
    if (!rows[0]) return;
    console.log(JSON.stringify({ type: "agent_deleted", bot, agent: rows[0].agent_id, why: "preview_reset" }));
    await this.camelRun.deleteAgent(rows[0].agent_id).catch(() => undefined);
  }

  /** A reset of a bot's test data: its generation's preview agents (and their histories) go. Failures are logged. */
  async removePreview(bot: string, generation?: number) {
    const { db } = this.options;
    const { rows } = await db.query("select agent_id from preview_agents where bot = $1 and ($2::int is null or generation = $2)", [bot, generation ?? null]);
    for (const { agent_id } of rows) {
      try {
        console.log(JSON.stringify({ type: "agent_deleted", bot, agent: agent_id, why: "preview_data_reset" }));
        await this.camelRun.deleteAgent(agent_id);
        await db.query("delete from preview_agents where agent_id = $1", [agent_id]);
      } catch (error) {
        console.error(JSON.stringify({ type: "preview_agent_delete_failed", bot, error: (error as Error).message }));
      }
    }
  }

  /** `agent.stop`: end the agent's running turn and those queued behind it. */
  async stop(bot: string, name: string | null, key: string) {
    this.checkKey(key);
    const resolved = (await this.declared(bot, name)).name;
    const { rows } = await this.options.db.query("select agent_id from bot_agents where bot = $1 and name = $2 and key = $3", [bot, resolved, key]);
    if (rows[0]) await this.camelRun.abort(rows[0].agent_id);
  }

  /** `agent.reset`: delete the agent, its history and files; the next send starts a new one. */
  async reset(bot: string, name: string | null, key: string) {
    this.checkKey(key);
    const resolved = name ?? (await this.declared(bot, null)).name;
    const { rows } = await this.options.db.query("select agent_id from bot_agents where bot = $1 and name = $2 and key = $3", [bot, resolved, key]);
    if (!rows[0]) return;
    console.log(JSON.stringify({ type: "agent_deleted", bot, agent: rows[0].agent_id, why: "reset" }));
    await this.camelRun.deleteAgent(rows[0].agent_id);
    await this.options.db.query("delete from bot_agents where bot = $1 and name = $2 and key = $3", [bot, resolved, key]);
  }

  /** A deleted bot's agents, definitions and turns. Everything is tried; the first failure is thrown after. */
  async removeBot(bot: string) {
    const { db } = this.options;
    const failures: unknown[] = [];
    await this.removePreview(bot);
    for (const { agent_id } of (await db.query("select agent_id from bot_agents where bot = $1", [bot])).rows) {
      try {
        await this.camelRun.deleteAgent(agent_id);
        await db.query("delete from bot_agents where agent_id = $1", [agent_id]);
      } catch (error) { failures.push(error); }
    }
    for (const { definition_id } of (await db.query("select definition_id from bot_agent_definitions where bot = $1", [bot])).rows) {
      try {
        await this.deleteDefinition(definition_id);
        await db.query("delete from bot_agent_definitions where definition_id = $1", [definition_id]);
      } catch (error) { failures.push(error); }
    }
    if (failures.length) throw failures[0];
    await db.query("delete from bot_agent_turns where bot = $1", [bot]);
  }

  /** Delete agents unused for `idleDays` (none with a turn not yet delivered): their history and files go with them. */
  async sweepIdle(idleDays: number, limit = 50): Promise<number> {
    let deleted = 0;
    await transaction(this.options.db, async sql => {
      const { rows } = await sql.query(`
        select bot, name, key, agent_id from bot_agents a
        where last_used_at < now() - $1 * interval '1 day'
          and not exists (select 1 from bot_agent_turns t where t.agent_id = a.agent_id and t.state <> 'delivered')
        order by last_used_at limit $2 for update skip locked`, [idleDays, limit]);
      for (const row of rows) {
        try {
          await this.camelRun.deleteAgent(row.agent_id);
          await sql.query("delete from bot_agents where bot = $1 and name = $2 and key = $3", [row.bot, row.name, row.key]);
          deleted++;
        } catch (error) {
          console.error(JSON.stringify({ type: "agent_idle_delete_failed", bot: row.bot, error: (error as Error).message }));
        }
      }
    });
    // Previews' agents go sooner: a week unused.
    const { rows: idle } = await this.options.db.query(`
      select agent_id, bot from preview_agents a where last_used_at < now() - interval '7 days'
        and not exists (select 1 from bot_agent_turns t where t.agent_id = a.agent_id and t.state <> 'delivered')
      order by last_used_at limit $1`, [limit]);
    for (const row of idle) {
      try {
        await this.camelRun.deleteAgent(row.agent_id);
        await this.options.db.query("delete from preview_agents where agent_id = $1", [row.agent_id]);
        deleted++;
      } catch (error) {
        console.error(JSON.stringify({ type: "preview_agent_idle_delete_failed", bot: row.bot, error: (error as Error).message }));
      }
    }
    if (deleted) console.log(JSON.stringify({ type: "agents_idle_deleted", count: deleted }));
    return deleted;
  }
}
