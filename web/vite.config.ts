import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";

const KNOWN_NAMES = path.resolve(import.meta.dirname, "../src/discord/known-names.ts");
// The made-with line and the About me limits: one file the server and the web app share (it has no imports).
const MADE_WITH = path.resolve(import.meta.dirname, "../src/discord/made-with.ts");

// The node serves the build from dist/web at "/", with an SPA fallback to index.html.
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
        // The names a bot can't newly take: the server's own list (no imports, so it builds here too).
        "@known-names": KNOWN_NAMES,
        "@made-with": MADE_WITH,
        "@": path.resolve(import.meta.dirname, "src"),
      },
    },
    define: { "import.meta.env.VITE_API": JSON.stringify(api) },
    build: { outDir: path.resolve(import.meta.dirname, "../dist/web"), emptyOutDir: true },
    server: {
      port: 5178,
      // The web app's own files, and the one it shares with the server.
      fs: { allow: [searchForWorkspaceRoot(import.meta.dirname), KNOWN_NAMES, MADE_WITH] },
      // Against a local node (see README.md): VITE_API=real npm run dev, the node on :8080 (or API_TARGET).
      proxy: api === "real" ? Object.fromEntries(["/api", "/auth"].map((prefix) => [prefix, { target: process.env.API_TARGET ?? "http://localhost:8080", changeOrigin: false }])) : undefined,
    },
    test: { include: ["src/**/*.test.ts"] },
  };
});
