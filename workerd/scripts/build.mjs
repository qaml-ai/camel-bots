// Bundles workerd/src/index.ts with esbuild into workerd/dist/, keeping .wasm files
// as external static ES imports so cloudflare/workerd loads them as native wasmModule bindings,
// and generates a ready-to-run dist/config.capnp for `workerd serve`.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });
fs.mkdirSync(path.join(ROOT, ".wrangler/do-storage"), { recursive: true });

const wasmAssets = new Map();

/**
 * Rewrites static `.wasm` imports to `./<shortName>.wasm` marked external,
 * and records their source paths so we copy them into `dist/`.
 */
const wasmExternalPlugin = {
  name: "workerd-wasm-external",
  setup(build) {
    build.onResolve({ filter: /\.wasm$/ }, (args) => {
      const absPath = path.resolve(args.resolveDir, args.path);
      let outName;
      if (absPath.includes("quickjs")) {
        outName = "quickjs.wasm";
      } else if (absPath.includes("resvg")) {
        outName = "resvg.wasm";
      } else {
        outName = path.basename(absPath);
      }
      wasmAssets.set(outName, absPath);
      return {
        path: `./${outName}`,
        external: true,
      };
    });
  },
};

const result = await esbuild.build({
  entryPoints: [path.join(ROOT, "src/index.ts")],
  outfile: path.join(DIST, "worker.js"),
  bundle: true,
  format: "esm",
  target: "es2022",
  platform: "neutral",
  mainFields: ["module", "main"],
  conditions: ["workerd", "worker", "browser", "import", "default"],
  external: ["cloudflare:workers"],
  plugins: [wasmExternalPlugin],
  metafile: true,
  sourcemap: false,
  minify: false,
});

for (const [outName, srcPath] of wasmAssets.entries()) {
  const destPath = path.join(DIST, outName);
  fs.copyFileSync(srcPath, destPath);
}

const wasmModuleEntries = [...wasmAssets.keys()]
  .sort()
  .map((name) => `    (name = "${name}", wasm = embed "${name}"),`)
  .join("\n");

// Generate ready-to-run Cap'n Proto configuration for `workerd serve dist/config.capnp`.
// Note: WORKERD_AUTH_TOKEN is read from process env when set via fromEnvironment (or defaults to "").
const capnpConfig = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = ".wrangler/do-storage", writable = true)),
  ],
  sockets = [
    (name = "http", address = "0.0.0.0:8787", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
${wasmModuleEntries}
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "camel-bots-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", fromEnvironment = "WORKERD_AUTH_TOKEN"),
  ],
);
`;

fs.writeFileSync(path.join(DIST, "config.capnp"), capnpConfig);

const workerBytes = fs.statSync(path.join(DIST, "worker.js")).size;
const wasmSummary = [...wasmAssets.keys()]
  .map((n) => `${n} (${(fs.statSync(path.join(DIST, n)).size / 1024).toFixed(1)} KiB)`)
  .join(", ");
console.log(
  `[workerd-build] Built dist/worker.js (${(workerBytes / 1024).toFixed(1)} KiB) + ${wasmSummary} + dist/config.capnp`,
);
void result;
