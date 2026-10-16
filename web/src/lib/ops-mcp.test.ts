import { expect, it } from "vitest";
import { claudeCodeCommand, cursorInstallLink, opsMcpName, opsMcpUrl, vscodeInstallLink } from "./ops-mcp";

const PROD = "https://bots.camelai.com";
const NEXT = "https://bots-next.camelai.com";

it("names the page's own node's server: production plainly, any other by its host", () => {
  expect(opsMcpUrl(PROD)).toBe("https://bots.camelai.com/ops/mcp");
  expect(opsMcpUrl(NEXT)).toBe("https://bots-next.camelai.com/ops/mcp");
  expect(opsMcpName(PROD)).toBe("camelbots-ops");
  expect(opsMcpName(NEXT)).toBe("camelbots-ops-bots-next");
  expect(opsMcpName("http://localhost:5173")).toBe("camelbots-ops-localhost");
});

it("gives Claude Code's command for every project", () => {
  expect(claudeCodeCommand(PROD)).toBe("claude mcp add --transport http --scope user camelbots-ops https://bots.camelai.com/ops/mcp");
});

it("builds Cursor's install link: its name, and the mcp.json entry as base64 JSON", () => {
  const link = new URL(cursorInstallLink(NEXT));
  expect(`${link.protocol}//${link.host}${link.pathname}`).toBe("cursor://anysphere.cursor-deeplink/mcp/install");
  expect(link.searchParams.get("name")).toBe("camelbots-ops-bots-next");
  expect(JSON.parse(atob(link.searchParams.get("config")!))).toEqual({ url: "https://bots-next.camelai.com/ops/mcp" });
});

it("builds VS Code's install link: the server's configuration as URL-encoded JSON", () => {
  const link = vscodeInstallLink(PROD);
  expect(link.startsWith("vscode:mcp/install?")).toBe(true);
  expect(JSON.parse(decodeURIComponent(link.slice("vscode:mcp/install?".length)))).toEqual({ name: "camelbots-ops", type: "http", url: "https://bots.camelai.com/ops/mcp" });
});
