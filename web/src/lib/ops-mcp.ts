import { translate as translateText } from "@/i18n";
/**
 * The ops dashboard's "Use with your AI" card: /ops/mcp (src/ops/mcp.ts) at the page's own origin, so staging's card
 * names staging's server, and how each AI client adds it. Each client's flow as its own docs had it on 2026-10-16:
 * - ChatGPT: chatgpt.com/plugins, + then "Add custom MCP server" (no Developer Mode needed); no link adds one by URL.
 *   developers.openai.com/api/docs/guides/custom-mcp-server
 * - Claude: Customize > Connectors (claude.ai/customize/connectors), "Add custom connector"; Team and Enterprise owners
 *   add it for everyone at Organization settings > Connectors. support.claude.com/en/articles/11175166
 * - Claude Code: `claude mcp add --transport http <name> <url>`, then /mcp to sign in. code.claude.com/docs/en/mcp
 * - Cursor: cursor://anysphere.cursor-deeplink/mcp/install?name=…&config=<base64 of the mcp.json server entry>.
 *   cursor.com/docs/mcp/install-links
 * - VS Code: vscode:mcp/install?<URL-encoded {name, type, url}>. code.visualstudio.com/docs/copilot/guides/mcp-developer-guide
 * Every client registers itself with the app's OAuth server (dynamic client registration, src/api/oauth.ts).
 */

/** The ops MCP server at `origin` (the page's). */
export const opsMcpUrl = (origin: string) => `${origin}/ops/mcp`;

/** What the server is called in a client: production's plainly, any other node's with its host's first label after it. */
export function opsMcpName(origin: string) {
  const host = new URL(origin).hostname;
  if (host === "bots.camelai.com") return "camelbots-ops";
  return `camelbots-ops-${host.split(".")[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`;
}

export const CHATGPT_PLUGINS_URL = "https://chatgpt.com/plugins";
export const CLAUDE_CONNECTORS_URL = "https://claude.ai/customize/connectors";
export const CLAUDE_ORG_CONNECTORS_URL = "https://claude.ai/admin-settings/connectors";

/** Claude Code's command, added for every project (`--scope user`). */
export const claudeCodeCommand = (origin: string) => translateText("claude mcp add --transport http --scope user {value1} {value2}", { value1: String(opsMcpName(origin)), value2: String(opsMcpUrl(origin)) });

/** Cursor's one-click install: its mcp.json entry for a remote server, base64 JSON. */
export const cursorInstallLink = (origin: string) =>
  translateText("cursor://anysphere.cursor-deeplink/mcp/install?name={value1}&config={value2}", { value1: String(encodeURIComponent(opsMcpName(origin))), value2: String(encodeURIComponent(btoa(JSON.stringify({ url: opsMcpUrl(origin) })))) });

/** VS Code's one-click install: the server's configuration, URL-encoded JSON. */
export const vscodeInstallLink = (origin: string) =>
  `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: opsMcpName(origin), type: "http", url: opsMcpUrl(origin) }))}`;
