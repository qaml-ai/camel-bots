import { z } from "zod";
import type { Db } from "../db.ts";
import type { OAuth } from "../api/oauth.ts";
import { clip } from "./events.ts";
import * as Q from "./queries.ts";
import { MODEL_KINDS, SEED_PROFILES, type ModelProfiles } from "../app/models.ts";

/**
 * The team's read-only operations MCP endpoint at /ops/mcp (docs/operations/observability.md), for a claude.ai custom
 * connector whose dashboards query production live. It signs in with the app's OAuth server (src/api/oauth.ts) for the
 * `ops` resource: a /mcp token is refused here and this one there, and only `team` (OPS_MCP_USERS) gets past the 403.
 *
 * Each tool answers rows (`{ rows: [...] }`) a dashboard charts as they are: counts, names and times only, never
 * message text, tokens, secrets or sessions, and nothing like the operator API's `--content`. Stateless JSON-RPC over
 * POST, as /mcp is (src/api/mcp.ts).
 */
export interface OpsMcpConfig {
  db: Db;
  oauth: OAuth;
  /** Discord user ids (OPS_MCP_USERS): who may use it, and whose accounts count as the team's in the rows. */
  team: string[];
  /** For `models`: the node's last read of camelRun's model profiles. */
  models?: ModelProfiles;
}

/** Miguel and Illiana, when OPS_MCP_USERS isn't set. */
export const OPS_MCP_USERS = ["770463394590490624", "358061924421861378"];
/** The tools, in the order tools/list gives them. */
export const OPS_TOOL_NAMES = ["users", "bots", "signups_daily", "events_hourly", "findings", "health", "models"] as const;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const CORS = {
  "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
  "access-control-expose-headers": "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version",
};
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface OpsTool<S extends z.ZodType = z.ZodType> {
  name: (typeof OPS_TOOL_NAMES)[number]; title: string; description: string; input: S;
  run(args: z.infer<S>): Promise<Record<string, unknown>>;
}

/**
 * The tools, with what each answers: /ops/mcp's, and the same for the team's dashboard page (GET /api/ops/:tool,
 * src/api/api.ts), so both answer the same rows, redacted the same way.
 */
export function opsTools(db: Db, team: string[], models?: ModelProfiles): OpsTool<any>[] {
  const tools: OpsTool<any>[] = [];
  const define = <S extends z.ZodType>(tool: OpsTool<S>) => { tools.push(tool); };

  define({
    name: "users", title: "Accounts",
    description: "One row per camelBots account, newest first: id, name, joined, ref (the link they signed up from), team (ours, or an operator-made account), last_signin, last_seen, bots, live_bots, events_7d, failed_7d and people_reached_7d (distinct Discord users their bots answered) over the last 7 days, last_bot_event, own_apps (name and status), dm_turns (camel-builder turns from Discord DMs) and builder_turns_14d (messages to camel-builder, last 14 days).",
    input: z.object({}),
    async run() { return { rows: await Q.dashboardUsers(db, team) }; },
  });

  define({
    name: "bots", title: "Bots",
    description: "One row per bot, newest first: id, name, owner, owner_id, team, created, live_version (null: never published), published (when that version went live), runs_on (the shared camel app or its own app), servers, events_7d, failed_7d, people_reached_7d, last_event and paused.",
    input: z.object({}),
    async run() { return { rows: await Q.dashboardBots(db, team) }; },
  });

  define({
    name: "signups_daily", title: "Signups by day",
    description: "Signups outside the team by UTC day and source (the ref of the link they came from, or direct): rows of day (YYYY-MM-DD), source and count. Days with none have no rows.",
    input: z.object({ days: z.number().int().min(1).max(365).default(90).describe("How many days back (1 to 365; 90 by default)") }),
    async run(args) { return { rows: await Q.signupsDaily(db, team, args.days) }; },
  });

  define({
    name: "events_hourly", title: "Bot events by hour",
    description: "Bot events (commands, messages, schedules, ...) by UTC hour and kind over the last hours: rows of hour (ISO), kind, ok, failed and team (whether the bot is the team's). Hours with none have no rows.",
    input: z.object({ hours: z.number().int().min(1).max(168).default(72).describe("How many hours back (1 to 168; 72 by default)") }),
    async run(args) { return { rows: await Q.eventsHourly(db, team, args.hours) }; },
  });

  define({
    name: "findings", title: "Watcher findings",
    description: "What the ops watcher found wrong: open findings first, then ones resolved in the last days. Rows of id, check, severity (warn or critical), summary, state (open or resolved), opened_at, last_seen_at, resolved_at and emailed.",
    input: z.object({ days: z.number().int().min(1).max(30).default(7).describe("Resolved findings from how many days back (1 to 30; 7 by default)") }),
    async run(args) {
      // The summary only: a finding's detail can quote an error.
      const rows = (await Q.findings(db, args.days)).map(finding => ({
        id: finding.id, check: finding.check, severity: finding.severity, summary: clip(finding.summary, 300), state: finding.resolvedAt ? "resolved" : "open",
        opened_at: finding.openedAt, last_seen_at: finding.lastSeenAt, resolved_at: finding.resolvedAt, emailed: finding.emailed,
      }));
      return { rows };
    },
  });

  define({
    name: "health", title: "Nodes and health",
    description: "One row per node seen in the last hour: node, live, bots (held), sha and started_at (the release it runs, since when) and gateway (its shared-gateway shards). Beside the rows, summary: open_findings, camelrun_spent_usd and camelrun_cap_usd this month, guilds (the camel app's servers), and the shared gateway's closes, stalls and fatal closes in 24 h.",
    input: z.object({}),
    async run() {
      const health = await Q.health(db);
      const gateway = (kind: string) => health.gateway24h.find(entry => entry.kind === kind)?.count ?? 0;
      return {
        rows: health.nodes.map(node => ({ node: node.node, live: node.live, bots: node.bots, sha: node.started?.sha ?? null, started_at: node.started?.at ?? null, gateway: node.started?.gateway ?? null })),
        summary: {
          open_findings: health.openFindings, camelrun_spent_usd: health.camelRunSpend?.spentUsd ?? null, camelrun_cap_usd: health.camelRunSpend?.capUsd ?? null,
          guilds: health.guilds?.count ?? null, gateway_closed_24h: gateway("gateway_closed"), gateway_stalled_24h: gateway("gateway_stalled"), gateway_fatal_24h: gateway("gateway_fatal"),
          last_deploy: health.deploys[0] ? { sha: health.deploys[0].sha, at: health.deploys[0].firstAt } : null,
        },
      };
    },
  });

  define({
    name: "models", title: "AI models",
    description: "Which models serve bots' built-in AI (camel picks them; bots can't): one row per model of each camelRun model profile's chain, most preferred first (bots-fast serves ctx.ai, bots-agent agents' turns), then any other model that served them. Rows of profile, position (1 = primary; null: not in the chain), model, health (ok, cooling, or null when unknown), cooling_until, reason, calls_1h, calls_24h, fallback_24h (calls of the profile where its primary served none) and last_served. Beside the rows, summary: supported (whether camelRun has profiles; null before the node read them), read_at, and source (camelrun, or seed when the chains are the checked-in ones because camelRun has none).",
    input: z.object({}),
    async run() {
      const known = models?.snapshot() ?? { profiles: null, at: null };
      const chains = known.profiles?.length
        ? known.profiles.map(profile => ({ profile: profile.name, models: profile.models, health: profile.health ?? [] }))
        : Object.entries(SEED_PROFILES).map(([profile, seed]) => ({ profile, models: seed.models, health: [] }));
      return {
        rows: await Q.modelRows(db, chains),
        summary: {
          supported: known.at === null ? null : known.profiles !== null, read_at: known.at ? new Date(known.at).toISOString() : null,
          source: known.profiles?.length ? "camelrun" : "seed", kinds: MODEL_KINDS,
        },
      };
    },
  });

  if (tools.map(tool => tool.name).join() !== OPS_TOOL_NAMES.join()) throw new Error("OPS_TOOL_NAMES is out of date");
  return tools;
}

export function createOpsMcp(config: OpsMcpConfig): (request: Request) => Promise<Response> {
  const { db, oauth, team } = config;
  const tools = opsTools(db, team, config.models);
  const toolList = tools.map(tool => ({
    name: tool.name, title: tool.title, description: tool.description,
    inputSchema: (({ $schema: _, ...schema }) => schema)(z.toJSONSchema(tool.input, { io: "input" }) as Record<string, unknown>),
    annotations: { title: tool.title, ...READ },
  }));

  const call = async (user: string, name: string, args: unknown) => {
    const tool = tools.find(entry => entry.name === name);
    if (!tool) return { content: [{ type: "text", text: `No tool ${name}` }], isError: true };
    const parsed = tool.input.safeParse(args ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return { content: [{ type: "text", text: `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}` }], isError: true };
    }
    try {
      const structured = await tool.run(parsed.data);
      return { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
    } catch (error) {
      console.error(JSON.stringify({ type: "ops_mcp_tool_failed", tool: name, user, error: (error as Error).message }));
      return { content: [{ type: "text", text: `${name} failed: ${clip(error, 200)}` }], isError: true };
    }
  };

  /** One JSON-RPC message's answer (null for a notification). */
  const answer = async (user: string, message: any): Promise<object | null> => {
    if (!message || typeof message !== "object" || typeof message.method !== "string") return { jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid request" } };
    if (message.id === undefined || message.id === null) return null;
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    const params = message.params ?? {};
    switch (message.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" && PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0];
        return ok({
          protocolVersion: asked, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "camelbots-ops", title: "camelBots operations", version: "1.0.0" },
          instructions: "Read-only production data of camelBots for its team's dashboards: each tool answers rows. Counts, names and times only; no messages or secrets.",
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: toolList });
      case "tools/call": return ok(await call(user, String(params.name ?? ""), params.arguments));
      case "resources/list": return ok({ resources: [] });
      case "resources/templates/list": return ok({ resourceTemplates: [] });
      case "prompts/list": return ok({ prompts: [] });
      default: return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  };

  const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { ...(body === null ? {} : { "content-type": "application/json" }), "cache-control": "no-store", ...CORS, ...headers } });

  return async request => {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...CORS, "access-control-max-age": "86400" } });
    const authorization = request.headers.get("authorization");
    const principal = await oauth.authenticate(authorization, "ops");
    if (!principal) {
      const metadata = `${oauth.reached(request)}/.well-known/oauth-protected-resource/ops/mcp`;
      return reply({ error: authorization ? "invalid_token" : "unauthorized", error_description: authorization ? "The token is invalid, expired, revoked, or not for /ops/mcp" : "Sign in with OAuth" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${metadata}"${authorization ? ", error=\"invalid_token\"" : ""}, scope="ops"`,
      });
    }
    // Checked on every request, so taking someone off OPS_MCP_USERS ends their access at the next deploy.
    if (!oauth.opsUser(principal.owner)) {
      return reply({ error: "forbidden", error_description: "camelBots operations is for the camelBots team only: this account isn't on OPS_MCP_USERS" }, 403);
    }
    if (request.method !== "POST") return reply({ jsonrpc: "2.0", error: { code: -32000, message: "This server is stateless: POST each message" }, id: null }, 405, { allow: "POST" });
    let body: any;
    try { body = await request.json(); } catch { return reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400); }
    const messages = Array.isArray(body) ? body : [body];
    const answers = (await Promise.all(messages.map(message => answer(principal.owner, message)))).filter(entry => entry !== null);
    if (!answers.length) return reply(null, 202);
    return reply(Array.isArray(body) ? answers : answers[0]);
  };
}
