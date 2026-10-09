import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { AgentRuntime, type Builtin, type DefinitionInput } from "@camelai/run";
import { transaction } from "../db.ts";
import type { AgentSendOptions, AudioInput, BotAgentConfig, BotEvent, BotManifest, Snowflake, Transcript } from "../types.ts";
import { HostError } from "../discord/index.ts";
import { withTranscripts } from "./ai.ts";
import { CamelRun, CamelRunError, type CamelRunConfig } from "./camelrun.ts";
import type { Versions } from "./versions.ts";

/** Limits on a bot's agents and their turns (docs/agents.md, "Limits and billing"). */
export const TURN_LIMITS = Object.freeze({
  /** Turns running or queued at once, across a bot's agents. */
  perBot: 4,
  textCharacters: 16_000,
  keyCharacters: 64,
  /** camelRun agents a bot may have (one per name and key). */
  agentsPerBot: 1_000,
  defaultMaxSeconds: 600,
  /** A turn's default budget: this share of the bot's daily one. */
  defaultBudgetShare: 0.25,
  /** How long a node holds a turn it watches before another may take it. */
  leaseMs: 60_000,
});

/** What a bot is told when camelRun's own spending limit (the tenant's monthly cap), not its daily budget, stops a turn. */
export const SERVICE_LIMIT = "AI is unavailable right now: the AI service's spending limit has been reached";
export const dailyLimit = (usd: number) => `This bot has used today's AI budget ($${usd}); it resets at midnight UTC`;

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
  /** Each bot's AI spend per UTC day, shared with ctx.ai (bot_ai_spend). */
  dailyUsd: number;
  /** Where camelRun reaches bots' tools (`<publicUrl>/agents/mcp/<bot>`); without it agents get no bot tools. */
  publicUrl?: string;
  /** `send`'s audio, transcribed and billed to the bot's day (ctx.transcribe's). */
  transcribe?: (bot: string, audio: AudioInput) => Promise<Transcript>;
  /** A turn was started here: watch it now (src/app/turns.ts). */
  onStarted?: (turn: string) => void;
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
    ...(images ? ["To show an image you made with generate_image, present it with present_file: it is attached to your reply in Discord (10 at most, 10 MB each). Don't paste its path or link."] : []),
  ].join("\n");
}

/** camelRun's builtins for a bot agent's: `images` is generate_image (the 0.18 SDK's Builtin type predates it). */
const BUILTINS = { web: ["web_search", "web_fetch"], images: ["generate_image" as Builtin] } as const;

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

  constructor(options: AgentsOptions) {
    this.options = options;
    this.runtime = new AgentRuntime({ apiKey: options.camelRun.apiKey, url: options.camelRun.url, ...(options.camelRun.fetch ? { fetch: options.camelRun.fetch } : {}) });
    this.camelRun = new CamelRun(options.camelRun);
    this.env = environment(options.publicUrl);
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
    const longest = Math.max(0, ...tools.map(tool => tool.timeoutMs ?? 30_000));
    return {
      name: `${botName}: ${name}`.slice(0, 100),
      systemPrompt: `${preamble(botName, builtins.has("images"))}\n\n${config.instructions}`,
      ...(config.model ? { model: config.model } : {}),
      ...(config.thinking ? { thinkingLevel: config.thinking } : {}),
      builtins: [...builtins.has("web") ? BUILTINS.web : [], ...builtins.has("images") ? BUILTINS.images : []],
      codeMode: builtins.has("code"),
      fileTools: builtins.has("files"),
      runLimits: { maxSeconds: config.limits?.maxSeconds ?? TURN_LIMITS.defaultMaxSeconds },
      mcpServers: tools.length && this.options.publicUrl ? [{
        name: "bot", url: new URL(toolsPath(bot), this.options.publicUrl).toString(), auth: { type: "runtime" as const },
        audience: toolsAudience(tenant, bot, this.options.publicUrl),
        allowTools: tools.map(tool => tool.name), exposure: builtins.has("code") ? "both" as const : "direct" as const,
        timeoutMs: longest + 10_000,
      }] : [],
    };
  }

  /**
   * A release's agents in camelRun: each manifest agent's definition upserted (camelRun refuses a model it does not
   * know, and its message fails the release before anything changes). Returns what `apply` then applies.
   */
  async prepare(bot: string, botName: string, manifest: BotManifest): Promise<Array<{ name: string; id: string; revision: number }>> {
    const prepared = [];
    const tenant = Object.keys(manifest.agents ?? {}).length ? await this.tenant() : "";
    for (const [name, config] of Object.entries(manifest.agents ?? {})) {
      let definition;
      try {
        definition = await this.runtime.upsertDefinition(this.definitionKey(bot, name), this.definitionInput(bot, botName, name, config, manifest, tenant));
      } catch (error) {
        throw new HostError(`camelRun refused agent "${name}": ${(error as Error).message}`);
      }
      prepared.push({ name, id: definition.id, revision: definition.revision });
    }
    return prepared;
  }

  /** After the release: record the definitions, and apply each new revision to the bot's live agents of its name. */
  async apply(bot: string, prepared: Array<{ name: string; id: string; revision: number }>) {
    for (const { name, id, revision } of prepared) {
      const { rows } = await this.options.db.query("select definition_id, revision from bot_agent_definitions where bot = $1 and name = $2", [bot, name]);
      await this.options.db.query(`
        insert into bot_agent_definitions (bot, name, definition_id, revision) values ($1, $2, $3, $4)
        on conflict (bot, name) do update set definition_id = excluded.definition_id, revision = excluded.revision`, [bot, name, id, revision]);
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
  }

  /** What is left of the bot's day, in USD (ctx.ai and agents share it). */
  async budgetLeft(bot: string): Promise<number> {
    const { rows } = await this.options.db.query("select usd from bot_ai_spend where bot = $1 and day = (now() at time zone 'utc')::date", [bot]);
    return this.options.dailyUsd - Number(rows[0]?.usd ?? 0);
  }

  /** The manifest agent `name` names (its only one, when null) and its configuration in the released version. */
  private async declared(bot: string, name: string | null): Promise<{ name: string; config: BotAgentConfig; manifest: BotManifest }> {
    const version = await this.options.versions.released(bot);
    const agents = version?.manifest.agents ?? {};
    const names = Object.keys(agents);
    if (name === null) {
      if (names.length !== 1) throw new HostError(names.length ? `This bot has several agents (${names.join(", ")}): name one, ctx.agent(key, "${names[0]}")` : "This bot declares no agents: add them to manifest.agents");
      name = names[0];
    }
    const config = agents[name];
    if (!config) throw new HostError(`This bot has no agent "${name}"${names.length ? ` (it has ${names.join(", ")})` : ""}`);
    return { name, config, manifest: version!.manifest };
  }

  private checkKey(key: string) {
    if (!key || key.length > TURN_LIMITS.keyCharacters) throw new HostError(`An agent's key is 1-${TURN_LIMITS.keyCharacters} characters`);
  }

  /** The bot's agent for (name, key), made in camelRun on first use from the bot's definition. */
  private async agentFor(bot: string, name: string, key: string, manifest: BotManifest): Promise<string> {
    const { db } = this.options;
    const known = await db.query("update bot_agents set last_used_at = now() where bot = $1 and name = $2 and key = $3 returning agent_id", [bot, name, key]);
    if (known.rows[0]) return known.rows[0].agent_id;
    const count = await db.query("select count(*)::int as n from bot_agents where bot = $1", [bot]);
    if (count.rows[0].n >= TURN_LIMITS.agentsPerBot) throw new HostError(`This bot has ${TURN_LIMITS.agentsPerBot} agents; reset some (agent.reset()) or reuse their keys`);
    let definition = (await db.query("select definition_id from bot_agent_definitions where bot = $1 and name = $2", [bot, name])).rows[0]?.definition_id;
    if (!definition) {
      // Released before its agents were set up (or their setup failed then): set them up now.
      const profile = await db.query("select name from discord_bots where bot = $1", [bot]);
      const prepared = await this.prepare(bot, profile.rows[0]?.name ?? bot, manifest);
      await this.apply(bot, prepared);
      definition = prepared.find(entry => entry.name === name)?.id;
    }
    const owner = (await db.query("select owner from app_bots where bot = $1", [bot])).rows[0]?.owner ?? `bot:${bot}`;
    const { session } = await this.runtime.upsertAgent(this.agentKey(bot, name, key), {
      definition, subject: owner, context: { bot, agent: name, key }, name: `${bot}/${name}/${key}`.slice(0, 100),
    });
    await db.query(`
      insert into bot_agents (bot, name, key, agent_id) values ($1, $2, $3, $4)
      on conflict (bot, name, key) do update set agent_id = excluded.agent_id, last_used_at = now()`, [bot, name, key, session.id]);
    return session.id;
  }

  /**
   * `agent.send`: start a turn and return its id once camelRun has accepted it. Everything the bot can be refused (its
   * budget, its turns, its agent's name, the text) is checked first; the turn is recorded (leased to this node) before
   * camelRun is asked, so whatever happens next some node finds it and ends it.
   */
  async send(request: {
    bot: string; event: BotEvent; name: string | null; key: string; text: string; options: AgentSendOptions; stream?: StreamHost;
  }): Promise<{ turn: string }> {
    const { db } = this.options;
    const { bot, event, key, options } = request;
    const audio = options.audio ?? [];
    if (!request.text.trim() && !audio.length) throw new HostError("send needs some text or audio");
    let text = request.text;
    if (text.length > TURN_LIMITS.textCharacters) throw new HostError(`send takes at most ${TURN_LIMITS.textCharacters} characters`);
    this.checkKey(key);
    if (options.data && (Object.keys(options.data).length > 8 || Object.entries(options.data).some(([k, v]) => k.length > 64 || v.length > 512))) {
      throw new HostError("data has at most 8 keys of 64 characters, with values of at most 512");
    }
    const { name, config, manifest } = await this.declared(bot, request.name);
    const left = await this.budgetLeft(bot);
    if (left <= 0) throw new HostError(dailyLimit(this.options.dailyUsd));
    const budget = Math.min(options.maxUsd ?? config.limits?.maxUsd ?? this.options.dailyUsd * TURN_LIMITS.defaultBudgetShare, config.limits?.maxUsd ?? Infinity, left);

    const origin = {
      guild: event.guild ?? null,
      channel: event.channel ?? null,
      user: options.user ?? event.user ?? null,
    };
    // Where the answer streams, and the interaction response it takes over, if any.
    let target: StreamTarget | undefined;
    let interaction: { token: string; applicationId: Snowflake } | undefined;
    if (options.stream) {
      if (!request.stream) throw new HostError("This event cannot stream to Discord");
      if (options.stream !== true) target = { kind: "channel", channel: await request.stream.checkChannel(options.stream.channel) };
      else if (event.kind === "message") target = { kind: "reply", channel: event.channel, replyTo: event.message.id };
      else {
        const response = request.stream.takeResponse();
        if (response) {
          target = { kind: "interaction", channel: event.channel!, ...(response.ephemeral ? { ephemeral: true } : {}) };
          interaction = { token: response.token, applicationId: response.applicationId };
        } else if (event.channel) target = { kind: "channel", channel: event.channel };
        else throw new HostError("This event has no channel to stream into: send({ stream: { channel } })");
      }
    }

    const agentId = await this.agentFor(bot, name, key, manifest);
    if (audio.length) {
      // Heard here, before the turn is recorded: its transcripts lead the text the agent gets.
      if (!this.options.transcribe) throw new HostError("Transcription is not set up on this server");
      const heard = [];
      for (const entry of audio) heard.push({ audio: entry, transcript: await this.options.transcribe(bot, entry) });
      text = withTranscripts(text, heard);
    }
    const turn = `t${randomBytes(12).toString("hex")}`;
    const spend = Math.max(0.000001, Math.round(budget * 1e6) / 1e6);
    const busy = await transaction(db, async sql => {
      // One send at a time per bot here, so two at once cannot both take the last turn.
      await sql.query("select pg_advisory_xact_lock(hashtext('camel-bots-turns:' || $1))", [bot]);
      const { rows } = await sql.query("select count(*)::int as n from bot_agent_turns where bot = $1 and state = 'running'", [bot]);
      if (rows[0].n >= TURN_LIMITS.perBot) return true;
      await sql.query(`
        insert into bot_agent_turns (id, bot, name, key, agent_id, state, guild, channel, user_id, user_name, data, stream, interaction_token, interaction_app, budget_usd, lease_node, lease_until)
        values ($1, $2, $3, $4, $5, 'running', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now() + $16 * interval '1 millisecond')`,
        [turn, bot, name, key, agentId, origin.guild, origin.channel, origin.user?.id ?? null, origin.user?.name ?? null, JSON.stringify(options.data ?? {}),
          target ? JSON.stringify({ target, messages: [] }) : null, interaction?.token ?? null, interaction?.applicationId ?? null, spend, this.options.node, TURN_LIMITS.leaseMs]);
      return false;
    });
    if (busy) throw new HostError(`This bot has ${TURN_LIMITS.perBot} agent turns running; try again when one ends`);

    try {
      await this.camelRun.prompt(agentId, {
        text, requestId: turn, spendLimit: { usd: spend }, metadata: { bot, turn },
        ...(origin.user ? { from: { id: origin.user.id, name: origin.user.name } } : {}),
      });
    } catch (error) {
      await db.query("delete from bot_agent_turns where id = $1", [turn]);
      const status = (error as CamelRunError).status;
      console.error(JSON.stringify({ type: "agent_send_failed", bot, name, status, code: (error as CamelRunError).code, error: (error as Error).message }));
      if (status === 404) await db.query("delete from bot_agents where bot = $1 and name = $2 and key = $3", [bot, name, key]);
      if (status === 402) throw new HostError(SERVICE_LIMIT);
      if (status === 429) throw new HostError("The AI service is busy; try again in a moment");
      throw new HostError(status === 404 ? "The agent was gone; send again to start it over" : "The agent could not start; try again");
    }
    this.options.onStarted?.(turn);
    return { turn };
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
    await this.camelRun.deleteAgent(rows[0].agent_id);
    await this.options.db.query("delete from bot_agents where bot = $1 and name = $2 and key = $3", [bot, resolved, key]);
  }

  /** A deleted bot's agents, definitions and turns. Everything is tried; the first failure is thrown after. */
  async removeBot(bot: string) {
    const { db } = this.options;
    const failures: unknown[] = [];
    for (const { agent_id } of (await db.query("select agent_id from bot_agents where bot = $1", [bot])).rows) {
      try {
        await this.camelRun.deleteAgent(agent_id);
        await db.query("delete from bot_agents where agent_id = $1", [agent_id]);
      } catch (error) { failures.push(error); }
    }
    for (const { definition_id } of (await db.query("select definition_id from bot_agent_definitions where bot = $1", [bot])).rows) {
      try {
        await this.runtime.deleteDefinition(definition_id).catch(error => { if ((error as { status?: number }).status !== 404) throw error; });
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
    if (deleted) console.log(JSON.stringify({ type: "agents_idle_deleted", count: deleted }));
    return deleted;
  }
}
