import {
  cpSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

// Source preparation only. Caller must independently verify the deployed OAuth
// endpoint; this script makes no network requests, uploads or registrations.
export function buildPackage({ endpoint, output, endpointVerified = false }) {
  const url = new URL(endpoint);
  if (
    !endpointVerified ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/chatgpt/mcp" ||
    url.href !== endpoint
  )
    throw Error(
      "An explicitly verified exact HTTPS ChatGPT MCP endpoint is required",
    );
  const source = dirname(fileURLToPath(import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "camel-bots-plugin-"));
  try {
    const dest = join(root, "camel-bots");
    cpSync(join(source, "skills"), join(dest, "skills"), {
      recursive: true,
      filter(path) {
        if (
          lstatSync(path).isSymbolicLink() ||
          basename(path).startsWith(".") ||
          basename(path) === "node_modules"
        )
          throw Error(
            "Skill package must not contain symlinks, hidden files or dependencies",
          );
        return true;
      },
    });
    const manifest = JSON.parse(
      readFileSync(join(source, "plugin.json"), "utf8"),
    );
    if (
      manifest.name !== "camel-bots" ||
      manifest.apps ||
      manifest.extensions?.["com.openai"]?.apps
    )
      throw Error("Unexpected plugin identity or app bindings");
    writeFileSync(
      join(dest, "plugin.json"),
      JSON.stringify(manifest, null, 2) + "\n",
    );
    writeFileSync(
      join(dest, "mcp.json"),
      JSON.stringify(
        {
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: {
            "camel-bots": { type: "streamable-http", url: endpoint },
          },
        },
        null,
        2,
      ) + "\n",
    );
    const archive = resolve(output);
    // zip otherwise updates an old archive and can retain unrelated stale files.
    const bytes = execFileSync("zip", ["-q", "-r", "-", "camel-bots"], {
      cwd: root,
      maxBuffer: 4 * 1024 * 1024,
    });
    writeFileSync(archive, bytes, { mode: 0o600 });
    return archive;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [endpoint, output, verified] = process.argv.slice(2);
  if (!endpoint || !output || verified !== "--endpoint-verified")
    throw Error(
      "Usage: node build-package.mjs VERIFIED_HTTPS_ENDPOINT OUTPUT.zip --endpoint-verified",
    );
  console.log(buildPackage({ endpoint, output, endpointVerified: true }));
}
