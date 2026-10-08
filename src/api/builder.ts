import { readFileSync } from "node:fs";
import { Agents, schema, tool } from "@camelai/run";
import { createAgentHandler, serveTools, type AgentHandler } from "@camelai/run/server";
import type { Db } from "../db.ts";
import { BOT_SDK } from "../runtime/typecheck.ts";
import { Drafts, mountDraft } from "./drafts.ts";
import type { Bots } from "./bots.ts";
import type { Auth } from "./auth.ts";

/**
 * What every builder agent is told: docs/builder.md (the module, ctx, Discord's limits), docs/bot-authoring.md
 * (storage), and the bot SDK's types, which `check` typechecks against.
 */
export const BUILDER_INSTRUCTIONS = [
  readFileSync(new URL("../../docs/builder.md", import.meta.url), "utf8"),
  readFileSync(new URL("../../docs/bot-authoring.md", import.meta.url), "utf8"),
  `# The types: "camel-bots"\n\n\`\`\`ts\n${BOT_SDK}\`\`\`\n`,
].join("\n");

export interface BuilderConfig {
  db: Db;
  bots: Bots;
  auth: Auth;
  camelRun: { url: string; apiKey: string; fetch?: typeof globalThis.fetch };
  /** Where camelRun reaches this app's tools: `<publicUrl>/builder/mcp`. */
  publicUrl: string;
  /**
   * Other URLs the app answers at (https://bots-next.camelai.com): the tools also accept identity tokens for
   * `<alias>/builder/mcp`, which an agent still on an older revision of the definition carries.
   */
  publicAliases?: string[];
  model?: string;
}

/** A bot's builder agent: one per bot, made from the builder definition, acting for the bot's owner. */
export const agentKey = (bot: string) => `builder-${bot}`;
const TOOLS_PATH = "/builder/mcp";
/** How recent a definition's update must be for this process to apply it to live agents (see definitionId). */
const APPLY_WINDOW_MS = 120_000;
/** Production's public URL: its builder definition keeps the plain key its agents were made from. */
const PRODUCTION_URL = "https://bots.camelai.com";

/**
 * The builder definition's key in camelRun, one per environment: `camel-bots-builder` for production, and
 * `camel-bots-builder-<host>` for any other public URL (a dev tunnel, staging). Environments sharing a camelRun tenant
 * then never upsert, or apply, each other's definition (2026-10-08: a dev node pointed production's builders at its
 * tunnel).
 */
export function definitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bots-builder";
  // Keys are 1 to 80 letters, digits, _ and -.
  return `camel-bots-builder-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

/**
 * The builder: a camelRun agent per bot. It works on the bot's draft with camelRun's own file tools, in the bot's draft
 * volume mounted at /bot (src/api/drafts.ts); its own workspace stays at /workspace, for scratch. Its other tools
 * (check, preview, save, logs, versions, read_version_file) this app serves over HTTP at /builder/mcp, named in the
 * builder definition (definitionKey); they read the draft from the volume. `save` makes the draft the bot's code, which the web app shows and a release
 * bundles. Every call carries the runtime's signed identity:
 * the agent's subject (the bot's owner) and its context (`{ bot }`), both set when the agent was made and out of the
 * model's reach. A call is answered only when that subject still owns that bot. The agent never releases or rolls
 * back: those are the owner's clicks. It reads released versions, and restores old code by writing it into the draft.
 *
 * Browsers read the conversation with a short-lived browser token (`session`) and send through `chat`, the SDK's
 * agent handler at /api/bots/:id/builder, which checks the session and the bot's owner on every request.
 */
export class Builder {
  private readonly config: BuilderConfig;
  readonly agents: Agents;
  readonly drafts: Drafts;
  private definition?: Promise<{ id: string; revision: number }>;
  private tenant?: Promise<string>;
  private tools?: Promise<(request: Request) => Promise<Response>>;

  /** /api/bots/:id/builder: @camelai/run's agent handler, for the chat client's sends, answers, stops and tokens. */
  readonly chat: AgentHandler;

  constructor(config: BuilderConfig) {
    this.config = config;
    this.agents = new Agents({ apiKey: config.camelRun.apiKey, url: config.camelRun.url, ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) });
    this.drafts = new Drafts(config.db, this.agents.runtime);
    this.chat = createAgentHandler({
      apiKey: config.camelRun.apiKey,
      url: config.camelRun.url,
      ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}),
      authorize: async request => {
        const session = await this.config.auth.session(request);
        const bot = /^\/api\/bots\/([^/]+)\/builder(?:\/|$)/.exec(new URL(request.url).pathname)?.[1];
        if (!session || !bot) return null;
        try { await this.config.bots.owned(session.user.id, decodeURIComponent(bot)); } catch { return null; }
        return { userId: session.user.id, name: session.user.name, agentKey: agentKey(decodeURIComponent(bot)), subject: session.user.id };
      },
      // The agent is set up (its draft mounted) before the handler's first use of it; unchanged, that is one query.
      agent: async auth => {
        const bot = auth.agentKey!.slice("builder-".length);
        await this.ensureAgent(bot, auth.userId);
        return this.setup(bot, auth.userId);
      },
      browserToken: { ttlSeconds: 900, redact: ["usage.cost"] },
      // Behind a proxy the request's own URL is not the app's: name the app's origin.
      allowedOrigins: [new URL(config.publicUrl).origin],
    });
  }

  /**
   * The builder definition's id, made or updated once per process. When this upsert changed it (a new revision: the
   * prompt, model or tools' URL changed), it is applied to the live builder agents too, which otherwise stay on the
   * revision they were made from.
   */
  definitionId(): Promise<string> {
    return this.defined().then(definition => definition.id);
  }

  private defined() {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<{ id: string; revision: number }> {
    const started = Date.now();
    const definition = await this.agents.runtime.upsertDefinition(definitionKey(this.config.publicUrl), {
      name: "camel-bots builder",
      description: "Builds one camel-bots Discord bot with its owner",
      systemPrompt: BUILDER_INSTRUCTIONS,
      // The draft is a volume of the agent's (/bot), which it works on with the runtime's file tools.
      fileTools: true,
      ...(this.config.model ? { model: this.config.model } : {}),
      mcpServers: [{ name: "bot", url: new URL(TOOLS_PATH, this.config.publicUrl).toString(), auth: { type: "runtime" }, exposure: "direct" }],
    });
    // Changed by this call (an unchanged upsert returns it as it was), or by another node starting with the same change
    // moments ago: applying twice is harmless. `revision` makes it apply only that revision, not a newer one.
    // And only a definition whose tools are this app's, at its public URL or an alias: never point live agents elsewhere.
    const ours = new Set([this.config.publicUrl, ...(this.config.publicAliases ?? [])].map(base => new URL(base).host));
    const hosts = (definition.mcpServers ?? []).map(server => { try { return new URL(String(server.url)).host; } catch { return ""; } });
    if (!hosts.every(host => ours.has(host))) {
      console.error(JSON.stringify({ type: "builder_definition_apply_refused", revision: definition.revision, hosts, ours: [...ours] }));
      return { id: definition.id, revision: definition.revision };
    }
    if (definition.revision > 1 && definition.updatedAt >= started - APPLY_WINDOW_MS) {
      const applied = await this.agents.runtime.updateDefinition(definition.id, { revision: definition.revision, apply: "all" });
      const failed = (applied.applied ?? []).filter(result => result.status === "failed");
      console.log(JSON.stringify({ type: "builder_definition_applied", revision: definition.revision, agents: applied.applied?.length ?? 0, failed: failed.length }));
    }
    return { id: definition.id, revision: definition.revision };
  }

  // The same here and in the chat handler, so neither reconfigures the agent the other made.
  private setup(bot: string, owner: string) {
    return this.definitionId().then(definition => ({ definition, subject: owner, context: { bot }, name: `builder for ${bot}` }));
  }

  /**
   * Make (or bring up to date) a bot's builder agent, with the bot's draft volume mounted at /bot. The runtime's own
   * call, not `agents.upsert`, which would also connect to the agent's events: this process serves no tools over that
   * connection, and holds none. What it was set up with is recorded on the bot, and while that is unchanged (the
   * definition's revision, the owner, the draft volume) camelRun is not asked again.
   */
  async ensureAgent(bot: string, owner: string): Promise<string> {
    const [definition, { rows }] = await Promise.all([
      this.defined(),
      this.config.db.query("select draft_volume, builder_agent, builder_setup from app_bots where bot = $1", [bot]),
    ]);
    const setupOf = (volume: string) => JSON.stringify([definition.id, definition.revision, owner, volume]);
    const known = rows[0];
    if (known?.builder_agent && known.draft_volume && known.builder_setup === setupOf(known.draft_volume)) return known.builder_agent;
    const [{ session }, volume] = await Promise.all([this.agents.runtime.upsertAgent(agentKey(bot), await this.setup(bot, owner)), this.drafts.volume(bot)]);
    await mountDraft(this.agents.runtime, session.id, volume);
    await this.config.db.query("update app_bots set builder_agent = $2, builder_setup = $3 where bot = $1", [bot, session.id, setupOf(volume.id)]);
    return session.id;
  }

  /** A deleted bot's builder agent and draft volume go: both are tried, and the first failure is thrown after. */
  async remove(bot: string) {
    const results = await Promise.allSettled([this.deleteAgent(bot), this.drafts.remove(bot)]);
    const failed = results.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
  }

  async deleteAgent(bot: string) {
    const session = await this.agents.runtime.agentCredentials(agentKey(bot)).catch(() => null);
    if (!session) return;
    const response = await (this.config.camelRun.fetch ?? fetch)(new URL(`/v1/agents/${encodeURIComponent(session.id)}`, this.config.camelRun.url), {
      // An operator's call: the agent's own token cannot delete it.
      method: "DELETE", headers: { authorization: `Bearer ${this.config.camelRun.apiKey}` },
    });
    if (!response.ok && response.status !== 404) throw new Error(`camelRun refused to delete the builder agent (${response.status})`);
  }

  /**
   * POST /api/bots/:id/builder/session: a browser token to read the agent, and the route to send through. (The web app
   * opens its chat on the route directly, which mints its own tokens.)
   */
  async session(bot: string, owner: string) {
    const agentId = await this.ensureAgent(bot, owner);
    const { token, expiresAt } = await this.agents.runtime.browserToken(agentId, { ttlSeconds: 900, redact: ["usage.cost"] });
    return { agentId, token, expiresAt, endpoint: `/api/bots/${bot}/builder` };
  }

  /** The tools, as a fetch handler for /builder/mcp, checking each call's identity token. */
  toolServer(): Promise<(request: Request) => Promise<Response>> {
    return this.tools ??= (async () => {
      const tenant = await (this.tenant ??= this.agents.runtime.me().then(me => me.tenant));
      return serveTools(this.toolset(), {
        runtime: this.config.camelRun.url, tenant,
        audience: [this.config.publicUrl, ...(this.config.publicAliases ?? [])].map(base => new URL(TOOLS_PATH, base).toString()),
        ...(this.config.camelRun.fetch ? { fetch: this.config.camelRun.fetch } : {}),
      });
    })().catch(error => { this.tools = undefined; throw error; });
  }

  /** The bot a call is for: its context's, when the agent's subject still owns it. */
  private async botOf(identity: { subject: string; context: Record<string, unknown> } | undefined): Promise<string> {
    const bot = identity?.context?.bot;
    if (typeof bot !== "string" || !identity) throw new Error("This agent is not a camel-bots builder");
    try { await this.config.bots.owned(identity.subject, bot); } catch { throw new Error("This bot no longer belongs to the agent's owner"); }
    return bot;
  }

  toolset() {
    const { bots, db } = this.config;
    const identityOf = (context: { identity?: { subject: string; context: Record<string, unknown> } }) => this.botOf(context.identity);
    return {
      check: tool({
        description: "Bundle and typecheck the draft (/bot): its manifest and handlers, or the problems (file, line, message) that stop it from building, loading or typechecking",
        input: schema.Object({}),
        execute: async (_args, context) => {
          const bot = await identityOf(context);
          return bots.check(bot, await this.drafts.read(bot));
        },
      }),
      save: tool({
        description: "Save the draft (/bot) as the bot's code, which its owner sees and releases. Saves only when the draft checks clean (as check); otherwise nothing is saved and the problems are returned.",
        input: schema.Object({}),
        execute: async (_args, context) => {
          const bot = await identityOf(context);
          return bots.save(bot, await this.drafts.read(bot));
        },
      }),
      preview: tool({
        description: "Run one event against the draft (/bot), with a scratch database that persists between previews. Returns the outcome (errors, logs) and the Discord actions the bot took (recorded, not sent).",
        input: schema.Object({
          kind: schema.Union([schema.Literal("message"), schema.Literal("command"), schema.Literal("interaction")]),
          content: schema.Optional(schema.String({ description: "message: its text" })),
          command: schema.Optional(schema.String({ description: "command: the command's name" })),
          options: schema.Optional(schema.Record(schema.String(), schema.Union([schema.String(), schema.Number(), schema.Boolean()]), { description: "command: its options" })),
          customId: schema.Optional(schema.String({ description: "interaction: the component's customId" })),
          values: schema.Optional(schema.Array(schema.String(), { description: "interaction: a select's values" })),
        }),
        timeoutMs: 120_000,
        execute: async (args, context) => {
          const bot = await identityOf(context);
          const { rows } = await db.query("select u.id, u.name from app_bots b join users u on u.id = b.owner where b.bot = $1", [bot]);
          return bots.preview({ id: rows[0].id, name: rows[0].name }, bot, args, await this.drafts.read(bot));
        },
      }),
      logs: tool({
        description: "The live bot's recent events (outcomes, errors) and logs, newest first",
        input: schema.Object({}),
        execute: async (_args, context) => {
          const bot = await identityOf(context);
          return { events: (await bots.events(bot)).items.slice(0, 20), logs: (await bots.logs(bot, undefined, 50)).items };
        },
      }),
      versions: tool({
        description: "The bot's released versions, newest first: when, by whom, its commands and schedules, whether it is the one running, and its files (empty when its source was not recorded). Read one with read_version_file.",
        input: schema.Object({}),
        execute: async (_args, context) => {
          const bot = await identityOf(context);
          const { rows } = await db.query("select version, array_agg(path order by path collate \"C\") as files from bot_version_files where bot = $1 group by version", [bot]);
          const files = new Map(rows.map(row => [row.version as number, row.files as string[]]));
          return (await bots.listVersions(bot)).map(version => ({ ...version, files: files.get(version.version) ?? [] }));
        },
      }),
      read_version_file: tool({
        description: "One file of a released version, as it was released (read only). To bring old code back, write it into /bot and save.",
        input: schema.Object({
          version: schema.Integer({ description: "The version's number", minimum: 1 }),
          path: schema.String({ description: "The file's path in the bot, like bot.ts or lib/dice.ts" }),
        }),
        execute: async (args, context) => {
          const bot = await identityOf(context);
          return bots.readVersionFile(bot, args.version, args.path.replace(/^\/bot\//, "").replace(/^\//, ""));
        },
      }),
    };
  }
}
