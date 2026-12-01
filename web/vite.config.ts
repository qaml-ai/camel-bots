import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";
import { BaseSequencer } from "vitest/node";

class InterleavedSequencer extends BaseSequencer {
  async shard(files: Parameters<BaseSequencer["shard"]>[0]) {
    const shard = this.ctx.config.shard;
    if (!shard) return files;
    return [...files]
      .sort((a, b) => (a.moduleId < b.moduleId ? -1 : a.moduleId > b.moduleId ? 1 : 0))
      .filter((_, i) => i % shard.count === shard.index - 1);
  }
}

// What the server and the web app share: the names a bot can't newly take, the made-with line and the About me limits
// (src/shared: files without imports, so they build here too; the Dockerfile copies the folder).
const SHARED = path.resolve(import.meta.dirname, "../src/shared");

// The node serves the build from dist/web at "/", with an SPA fallback to index.html, and activity.html at /activity.
export default defineConfig(({ command }) => {
  const api = process.env.VITE_API ?? (command === "build" ? "real" : "mock");
  return {
    plugins: [
      react(),
      tailwindcss(),
      // The dev server isn't production: the blue icons, as a node that isn't production's serves them (src/app/static.ts).
      {
        name: "staging-icons",
        apply: "serve",
        transformIndexHtml: (html: string) => html.replace(/href="\/(favicon|favicon-32|apple-touch-icon)\.(svg|png)"/g, 'href="/$1-staging.$2"'),
      },
    ],
    resolve: {
      alias: {
        "@api-impl": path.resolve(import.meta.dirname, `src/api/impl.${api === "real" ? "real" : "mock"}.ts`),
        "@shared": SHARED,
        "@": path.resolve(import.meta.dirname, "src"),
      },
    },
    define: { "import.meta.env.VITE_API": JSON.stringify(api) },
    build: {
      outDir: path.resolve(import.meta.dirname, "../dist/web"),
      emptyOutDir: true,
      // Two pages: the app, and the Discord Activity's shell (src/activity), which the node serves at /activity and
      // its files at /activity/assets/* as /assets/* (src/app/static.ts), so both find the same `/assets/...`. The
      // app's entry keeps its name, `index` (/assets/index-*.js and index-*.css, which e2e/production looks for).
      rolldownOptions: {
        input: { index: path.resolve(import.meta.dirname, "index.html"), activity: path.resolve(import.meta.dirname, "activity.html") },
      },
    },
    server: {
      port: 5178,
      // The web app's own files, and those it shares with the server.
      fs: { allow: [searchForWorkspaceRoot(import.meta.dirname), SHARED] },
      // Against a local node (see README.md): VITE_API=real npm run dev, the node on :8080 (or API_TARGET).
      proxy: api === "real" ? Object.fromEntries(["/api", "/auth"].map((prefix) => [prefix, { target: process.env.API_TARGET ?? "http://localhost:8080", changeOrigin: false }])) : undefined,
    },
    test: { include: ["src/**/*.test.{ts,tsx}"], sequence: { sequencer: InterleavedSequencer } },
  };
});
