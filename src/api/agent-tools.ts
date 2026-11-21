import type pg from "pg";
import type { CallToolResult, McpTool, ToolContext, ToolServer } from "@camelai/run";
import { serveTools } from "@camelai/run/server";
import type { ToolEvent } from "../types.ts";
import type { Dispatched } from "../app/dispatcher.ts";
import type { Versions } from "../app/versions.ts";
import { toolsAudience, type PreviewTurn } from "../app/agents.ts";
import { BUILDER_V2_RUNTIME, type BuilderV2Tenant } from "../app/builder-v2.ts";
import type { PreviewRun } from "../app/preview-runs.ts";
import type { BotToolSpec } from "../types.ts";

export const AGENT_TOOLS_PATH = /^\/agents\/mcp\/([A-Za-z0-9_-]{1,64})$/;

function isV2RuntimeToken(request: Request): boolean {
  const auth = request.headers.get("authorization");
  if (!auth?.startsWith("Bearer ")) return false;
  const parts = auth.slice(7).split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as { iss?: unknown };
    return payload?.iss === BUILDER_V2_RUNTIME;
  } catch { return false; }
}

export interface AgentToolsConfig {
  db: pg.Pool;
  versions: Versions;
  /** Run a tool event on its bot's owner (Dispatcher.dispatch). */
  dispatch: (event: ToolEvent) => Promise<Dispatched>;
  /** camelRun: its URL (its keys sign the identity tokens) and this app's tenant there. */
  runtime: string;
  tenant: () => Promise<string>;
  v2Tenant?: BuilderV2Tenant;
  publicUrl: string;
  publicAliases?: string[];
  fetch?: typeof globalThis.fetch;
  /** A preview's agent's call (Bots.previewTool): run on its code and test data, as a run of its test channel. */
  previewTool?: (input: { bot: string; preview: Omit<PreviewTurn, "run">; name: string; args: Record<string, unknown>; call: ToolEvent["call"] }) => Promise<PreviewRun>;
}

const failure = (message: string): CallToolResult => ({ content: [{ type: "text", text: message }], isError: true });
/**
 * A failed tool's error as its agent gets it: the first line, what went wrong. Its stack names the bot's own files and
 * lines (src/runtime/source-map.ts), which the agent can't act on and could repeat to the bot's members or hand back to
 * its code: that stays in the logs and errors the owner reads.
 */
const toolError = (error: string | undefined) => failure(error?.split("\n", 1)[0] || "The tool failed");

/**
 * Bots' tools for their agents (docs/agents.md, "Tools over MCP"): `<publicUrl>/agents/mcp/<bot>`, one URL per bot,
 * named in each of its agents' definitions. Every request carries camelRun's identity token for this tenant and this
 * URL. A call runs only for an agent of this bot (the token's context, set when the agent was made, out of the model's
 * reach), while the agent's subject still owns the bot and the bot is not paused, and only a tool of its released
 * version that the calling agent may use. It runs as a tool event on the bot's owner node.
 */
export function agentToolsHandler(config: AgentToolsConfig): (request: Request, bot: string) => Promise<Response> {
  const { db, versions } = config;
  // The bot's stable name, which current definitions use, and the URLs that agents on older revisions still name.
  const audience = (tenant: string, bot: string) => [toolsAudience(tenant, bot, config.publicUrl),
    ...[config.publicUrl, ...(config.publicAliases ?? [])].map(base => new URL(`/agents/mcp/${bot}`, base).toString())];

  /** A preview's agent's tools: its code's, as its last send recorded them. */
  const previewTools = async (bot: string, agent: string): Promise<BotToolSpec[] | null> => {
    const { rows } = await db.query("select tools from preview_agents where bot = $1 and agent_id = $2", [bot, agent]);
    return rows[0] ? rows[0].tools as BotToolSpec[] : null;
  };
  const asTool = (tool: BotToolSpec): McpTool => ({ name: tool.name, description: tool.description, inputSchema: tool.input });

  /**
   * A call by one of a preview's agents (its token's context names the test data's generation and the code): only
   * while its subject owns the bot, only its own tools, run on its test data (never the live bot's), and shown in the
   * test channel.
   */
  const previewCall = async (bot: string, name: string, args: Record<string, unknown>, context: ToolContext): Promise<CallToolResult> => {
    const identity = context.identity!;
    const agent = identity.context?.agent, key = identity.context?.key, code = identity.context?.code;
    const generation = Number(identity.context?.preview);
    if (typeof agent !== "string" || typeof key !== "string" || (code !== "saved" && code !== "draft") || !Number.isInteger(generation)) return failure("This agent is not one of this bot's");
    const { rows } = await db.query("select owner from app_bots where bot = $1", [bot]);
    const tools = await previewTools(bot, identity.agent);
    if (!rows[0] || identity.subject !== rows[0].owner || !tools || !config.previewTool) return failure("This agent is not one of this bot's");
    if (!tools.some(tool => tool.name === name)) return failure(`This agent has no tool ${name}`);
    const turn = (await db.query("select id, preview from bot_agent_turns where agent_id = $1 and state = 'running' order by created_at limit 1", [identity.agent])).rows[0];
    let run: PreviewRun;
    try {
      run = await config.previewTool({
        bot, preview: { owner: rows[0].owner, generation, code, actor: turn?.preview?.actor ?? "person" }, name, args: args ?? {},
        call: { id: context.idempotencyKey, agent: { name: agent, key }, turn: turn?.id ?? null },
      });
    } catch (error) {
      return failure(`The tool did not run: ${(error as Error).message}`);
    }
    if (!run.outcome?.ok) return toolError(run.outcome?.error);
    const value = run.outcome.result ?? null;
    return {
      content: [{ type: "text", text: JSON.stringify(value) }],
      ...(value && typeof value === "object" && !Array.isArray(value) ? { structuredContent: value as Record<string, unknown> } : {}),
    };
  };

  const server = (bot: string): ToolServer => ({
    async listTools(context): Promise<McpTool[]> {
      const identity = context?.identity;
      if (identity?.context?.preview !== undefined) return identity.context.bot === bot ? ((await previewTools(bot, identity.agent)) ?? []).map(asTool) : [];
      const version = await versions.releasedManifest(bot);
      return (version?.manifest.tools ?? []).map(asTool);
    },
    async callTool(name: string, args: Record<string, unknown>, context: ToolContext): Promise<CallToolResult> {
      const identity = context.identity;
      if (identity?.context?.preview !== undefined) return identity.context.bot === bot ? previewCall(bot, name, args, context) : failure("This agent is not one of this bot's");
      const agent = identity?.context?.agent, key = identity?.context?.key;
      if (!identity || identity.context?.bot !== bot || typeof agent !== "string" || typeof key !== "string") return failure("This agent is not one of this bot's");
      const { rows } = await db.query(`
        select b.owner, b.paused, exists (select 1 from bot_agents a where a.bot = $1 and a.agent_id = $2) as known
        from (select $1::text as bot) q left join app_bots b on b.bot = q.bot`, [bot, identity.agent]);
      const owner = rows[0]?.owner ?? `bot:${bot}`;
      if (identity.subject !== owner || !rows[0]?.known) return failure("This agent is not one of this bot's");
      if (rows[0]?.paused) return failure("The bot is paused: its tools are not available");
      const version = await versions.releasedManifest(bot);
      const declared = version?.manifest.agents?.[agent];
      if (!version?.manifest.tools?.some(tool => tool.name === name) || (declared?.tools && !declared.tools.includes(name))) return failure(`This agent has no tool ${name}`);
      const turn = await db.query(`
        select id, guild, channel, user_id, user_name from bot_agent_turns where agent_id = $1 and state = 'running' order by created_at limit 1`, [identity.agent]);
      const origin = turn.rows[0];
      // A running turn, including a DM or bot-wide turn, owns its origin. Only a voice call's recorded agent
      // may inherit that call's guild when there is no turn; bot-chosen keys carry no authority.
      const voice = origin ? undefined : (await db.query("select guild from voice_calls where bot = $1 and agent_id = $2 and state = 'live'", [bot, identity.agent])).rows[0];
      // Calls started before voice_calls kept their agent: a `voice-<guild>` key still names the server, but only one
      // of the owner's own, and only while that legacy call is still live.
      const keyed = !origin && !voice ? /^voice-(\d{17,20})$/.exec(key)?.[1] : undefined;
      const ownServer = keyed ? (await db.query(`select 1 from discord_bindings g where g.bot = $1 and g.guild = $2
        and exists (select 1 from voice_calls v where v.bot = g.bot and v.guild = g.guild and v.state = 'live' and v.agent_id is null)
        and not exists (select 1 from bot_public_servers s where s.bot = g.bot and s.guild = g.guild)`, [bot, keyed])).rowCount : 0;
      const event: ToolEvent = {
        kind: "tool", bot, at: Date.now(), name, args: args ?? {},
        call: { id: context.idempotencyKey, agent: { name: agent, key }, turn: origin?.id ?? null },
        guild: (origin ? origin.guild : voice?.guild ?? (ownServer ? keyed : null)) ?? null, channel: origin?.channel ?? null, user: origin?.user_id ? { id: origin.user_id, name: origin.user_name ?? "" } : null,
      };
      const result = await config.dispatch(event);
      if (!result.ran) return failure(`The tool did not run: ${result.reason}`);
      if (!result.outcome.ok) return toolError(result.outcome.error);
      const value = result.outcome.result ?? null;
      return {
        content: [{ type: "text", text: JSON.stringify(value) }],
        ...(value && typeof value === "object" && !Array.isArray(value) ? { structuredContent: value as Record<string, unknown> } : {}),
      };
    },
  });

  return async (request, bot) => {
    if (config.v2Tenant && isV2RuntimeToken(request)) {
      const tenant = config.v2Tenant.tenantId;
      return serveTools(server(bot), {
        runtime: BUILDER_V2_RUNTIME, tenant, audience: audience(tenant, bot), metadata: false,
        serverInfo: { name: "camel-bots", version: "1" },
        ...(config.fetch ? { fetch: config.fetch } : {}),
      })(request);
    }
    const tenant = await config.tenant();
    return serveTools(server(bot), {
      runtime: config.runtime, tenant, audience: audience(tenant, bot), metadata: false,
      serverInfo: { name: "camel-bots", version: "1" },
      ...(config.fetch ? { fetch: config.fetch } : {}),
    })(request);
  };
}
