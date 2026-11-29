import { z } from "zod";
import { transaction, type Db } from "../db.ts";
import { enabledScanLogin, type ScanLoginConfig } from "../api/scan-login.ts";
import { mintScanLoginToken, revokeScanLoginToken } from "../api/scan-login-tokens.ts";
import { writeOpsEvent } from "./events.ts";
import { manageScanAccount, scanAccountAction } from "./scan-account.ts";

export const OPS_ADMIN_MCP_PATH = "/ops/admin/mcp";
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const empty = z.strictObject({});
const named = z.strictObject({ name: z.string().trim().min(1).max(100) });
const rpc = z.object({ jsonrpc: z.literal("2.0"), id: z.union([z.string(), z.number()]).optional(), method: z.string(), params: z.unknown().optional() });
const initialize = z.object({ protocolVersion: z.string().optional() });
const toolCall = z.object({ name: z.string(), arguments: z.unknown().optional() });
const headers = { "cache-control": "no-store" };

const toolError = (message: string) => ({ content: [{ type: "text", text: message }], isError: true });

function tool<S extends z.ZodType>(name: string, description: string, input: S,
  hints: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean },
  run: (args: z.infer<S>) => Promise<Record<string, unknown>>) {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(input, { io: "input" });
  return {
    spec: { name, description, inputSchema, annotations: { ...hints, openWorldHint: false } },
    async call(args: unknown) {
      const parsed = input.safeParse(args === undefined ? {} : args);
      if (!parsed.success) return toolError("Invalid tool arguments");
      try {
        const result = await run(parsed.data);
        if (typeof result.error === "string") return toolError(result.error);
        // The bearer belongs only in the structured mint result, once, and is never echoed as text.
        const text = name === "scan_login_mint" ? "Token issued in structuredContent." : JSON.stringify(result);
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch {
        return toolError("Scan administration failed");
      }
    },
  };
}

/** Stateless MCP transport. The operator router authenticates the admin bearer before dispatching here. */
export function createOpsAdminMcp(db: Db, scanLogin: ScanLoginConfig | undefined, team: readonly string[], node?: string) {
  const account = async (action: "list" | "create" | "remove", name?: string) => {
    const parsed = scanAccountAction({ action, name });
    return parsed ? manageScanAccount(db, parsed, node) : { error: "Invalid scan account name" };
  };

  const tools = [
    tool("scan_account_list", "List dedicated scan accounts and their IDs.", empty,
      { readOnlyHint: true, destructiveHint: false, idempotentHint: true }, () => account("list")),
    tool("scan_account_create", "Create a dedicated scan account by name, or return the existing account.", named,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true }, ({ name }) => account("create", name)),
    tool("scan_account_remove", "Remove a dedicated scan account by name and end its sessions. Refuses accounts with bots or Discord apps.", named,
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true }, ({ name }) => account("remove", name)),
    tool("scan_login_mint", "Issue a one-time, 15-minute token for the configured scan account. Treat the token in structuredContent as a credential.", empty,
      { readOnlyHint: false, destructiveHint: false, idempotentHint: false }, async () => {
        const enabled = scanLogin && enabledScanLogin(scanLogin, team);
        if (!enabled) return { error: "Scan login is disabled" };
        const { secret, user } = enabled;
        return transaction(db, async sql => {
          const { rowCount } = await sql.query("select 1 from users where id = $1 and scan_account_name is not null and banned_at is null for key share", [user]);
          if (!rowCount) return { error: "SCAN_LOGIN_USER must identify an active dedicated scan account" };
          const minted = await mintScanLoginToken(sql, secret, user);
          await writeOpsEvent(sql, "scan_login_minted", user, { tokenHashPrefix: minted.hashPrefix }, node ?? null);
          return minted;
        });
      }),
    tool("scan_login_revoke", "Revoke an unused scan login token by its 12-character hash prefix.",
      z.strictObject({ hashPrefix: z.string().regex(/^[0-9a-f]{12}$/) }),
      { readOnlyHint: false, destructiveHint: true, idempotentHint: true }, ({ hashPrefix }) => transaction(db, async sql => {
        const user = await revokeScanLoginToken(sql, hashPrefix);
        const revoked = user !== null;
        await writeOpsEvent(sql, "scan_login_revoked", user, { tokenHashPrefix: hashPrefix, revoked }, node ?? null);
        return { revoked };
      })),
  ];

  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) return new Response(null, { status: 403, headers });
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "POST" } });
    const error = (code: number, message: string, id: string | number | null = null, status = 200) =>
      Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status, headers });
    let body: unknown;
    try { body = await request.json(); } catch { return error(-32700, "Parse error", null, 400); }
    const parsed = rpc.safeParse(body);
    if (!parsed.success) return error(-32600, "Invalid request", null, 400);
    const { id, method, params } = parsed.data;
    if (id === undefined) return new Response(null, { status: 202, headers });
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result }, { headers });
    switch (method) {
      case "initialize": {
        const init = initialize.safeParse(params ?? {});
        if (!init.success) return error(-32602, "Invalid parameters", id);
        const asked = init.data.protocolVersion;
        return ok({
          protocolVersion: asked && PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } }, serverInfo: { name: "camelbots-ops-admin", version: "1.0.0" },
        });
      }
      case "ping": return ok({});
      case "tools/list": return ok({ tools: tools.map(entry => entry.spec) });
      case "tools/call": {
        const call = toolCall.safeParse(params);
        if (!call.success) return error(-32602, "Invalid parameters", id);
        const entry = tools.find(entry => entry.spec.name === call.data.name);
        return entry ? ok(await entry.call(call.data.arguments)) : error(-32602, "Unknown tool", id);
      }
      default: return error(-32601, "Method not found", id);
    }
  };
}
