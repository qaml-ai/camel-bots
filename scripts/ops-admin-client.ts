import { parseArgs } from "node:util";

const ADMIN_PATH = "/ops/admin/mcp";

export function parseAdminArgs(args: string[], env: NodeJS.ProcessEnv) {
  try {
    const { values, positionals } = parseArgs({ args, options: { "ops-url": { type: "string" } }, allowPositionals: true });
    return { positionals, opsUrl: values["ops-url"] ?? env.OPS_URL };
  } catch {
    return null;
  }
}

export function adminEndpoint(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    if (!["/", ADMIN_PATH, `${ADMIN_PATH}/`].includes(url.pathname)) return null;
    url.pathname = ADMIN_PATH;
    return url;
  } catch {
    return null;
  }
}

export async function callOpsAdmin(url: URL, token: string, name: string, args: Record<string, unknown>, fetchAdmin: typeof fetch): Promise<Record<string, unknown>> {
  const id = 1;
  const response = await fetchAdmin(url, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error("Ops admin request failed");
  // This stateless endpoint returns one JSON result for each tool call.
  const reply = await response.json() as { id?: unknown; jsonrpc?: unknown; error?: unknown; result?: { isError?: boolean; structuredContent?: unknown } } | null;
  const content = reply?.result?.structuredContent;
  if (reply?.id !== id || reply.jsonrpc !== "2.0" || reply.error || reply.result?.isError || !content || typeof content !== "object" || Array.isArray(content)) {
    throw new Error("Ops admin tool failed");
  }
  return content as Record<string, unknown>;
}
