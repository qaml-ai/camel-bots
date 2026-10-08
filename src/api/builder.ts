import { readFileSync } from "node:fs";
import { Agents, schema, tool } from "@camelai/run";
import { createAgentHandler, serveTools, type AgentHandler } from "@camelai/run/server";
import type { Db } from "../db.ts";
import { BOT_SDK } from "../runtime/typecheck.ts";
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

/**
 * The builder: a camelRun agent per bot, whose tools (the bot's draft files, check, preview, logs) this app serves over
 * HTTP at /builder/mcp, named in the `camel-bots-builder` definition. Every call carries the runtime's signed identity:
 * the agent's subject (the bot's owner) and its context (`{ bot }`), both set when the agent was made and out of the
 * model's reach. A call is answered only when that subject still owns that bot. The agent never releases: that is
 * the owner's click.
 *
 * Browsers read the conversation with a short-lived browser token (`session`) and send through `chat`, the SDK's
 * agent handler at /api/bots/:id/builder, which checks the session and the bot's owner on every request.
 */
export class Builder {
  private readonly config: BuilderConfig;
  readonly agents: Agents;
  private definition?: Promise<string>;
  private tenant?: Promise<string>;
  private tools?: Promise<(request: Request) => Promise<Response>>;

  /** /api/bots/:id/builder: @camelai/run's agent handler, for the chat client's sends, answers, stops and tokens. */
  readonly chat: AgentHandler;

  constructor(config: BuilderConfig) {
    this.config = config;
    this.agents = new Agents({ apiKey: config.camelRun.apiKey, url: config.camelRun.url, ...(config.camelRun.fetch ? { fetch: config.camelRun.fetch } : {}) });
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
      agent: async auth => this.setup(auth.agentKey!.slice("builder-".length), auth.userId),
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
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const started = Date.now();
    const definition = await this.agents.runtime.upsertDefinition("camel-bots-builder", {
      name: "camel-bots builder",
      description: "Builds one camel-bots Discord bot with its owner",
      systemPrompt: BUILDER_INSTRUCTIONS,
      // The bot's files are its own tools' (bot_files); a workspace of the runtime's would only confuse the model.
      fileTools: false,
      ...(this.config.model ? { model: this.config.model } : {}),
      mcpServers: [{ name: "bot", url: new URL(TOOLS_PATH, this.config.publicUrl).toString(), auth: { type: "runtime" }, exposure: "direct" }],
    });
    // Changed by this call (an unchanged upsert returns it as it was), or by another node starting with the same change
    // moments ago: applying twice is harmless. `revision` makes it apply only that revision, not a newer one.
    if (definition.revision > 1 && definition.updatedAt >= started - APPLY_WINDOW_MS) {
      const applied = await this.agents.runtime.updateDefinition(definition.id, { revision: definition.revision, apply: "all" });
      const failed = (applied.applied ?? []).filter(result => result.status === "failed");
      console.log(JSON.stringify({ type: "builder_definition_applied", revision: definition.revision, agents: applied.applied?.length ?? 0, failed: failed.length }));
    }
    return definition.id;
  }

  // The same here and in the chat handler, so neither reconfigures the agent the other made.
  private setup(bot: string, owner: string) {
    return this.definitionId().then(definition => ({ definition, subject: owner, context: { bot }, name: `builder for ${bot}` }));
  }

  /**
   * Make (or bring up to date) a bot's builder agent. The runtime's own call, not `agents.upsert`, which would also
   * connect to the agent's events: this process serves no tools over that connection, and holds none.
   */
  async ensureAgent(bot: string, owner: string): Promise<string> {
    const { session } = await this.agents.runtime.upsertAgent(agentKey(bot), await this.setup(bot, owner));
    return session.id;
  }

  async deleteAgent(bot: string) {
    const session = await this.agents.runtime.agentCredentials(agentKey(bot)).catch(() => null);
    if (!session) return;
    const response = await (this.config.camelRun.fetch ?? fetch)(new URL(`/v1/agents/${encodeURIComponent(session.id)}`, this.config.camelRun.url), {
      method: "DELETE", headers: { authorization: `Bearer ${session.token}` },
    });
    if (!response.ok && response.status !== 404) throw new Error(`camelRun refused to delete the builder agent (${response.status})`);
  }

  /** POST /api/bots/:id/builder/session: a browser token to read the agent, and the route to send through. */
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
      list_files: tool({
        description: "List the bot's draft files and their sizes",
        input: schema.Object({}),
        execute: async (_args, context) => bots.files(await identityOf(context)),
      }),
      read_file: tool({
        description: "Read one of the bot's draft files",
        input: schema.Object({ path: schema.String({ description: "e.g. bot.ts" }) }),
        execute: async ({ path }, context) => (await bots.readFile(await identityOf(context), path)).content,
      }),
      write_file: tool({
        description: "Create or replace one of the bot's draft files (the whole content)",
        input: schema.Object({ path: schema.String(), content: schema.String() }),
        execute: async ({ path, content }, context) => bots.writeFile(await identityOf(context), path, content),
      }),
      delete_file: tool({
        description: "Delete one of the bot's draft files",
        input: schema.Object({ path: schema.String() }),
        execute: async ({ path }, context) => { await bots.deleteFile(await identityOf(context), path); return { deleted: path }; },
      }),
      check: tool({
        description: "Bundle the draft: its manifest, or the problems (file, line, message) that stop it from building or loading",
        input: schema.Object({}),
        execute: async (_args, context) => bots.check(await identityOf(context)),
      }),
      preview: tool({
        description: "Run one event against the draft, with a scratch database that persists between previews. Returns the outcome (errors, logs) and the Discord actions the bot took (recorded, not sent).",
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
          return bots.preview({ id: rows[0].id, name: rows[0].name }, bot, args);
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
    };
  }
}
