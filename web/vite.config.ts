import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The node serves the build from dist/web at "/", with an SPA fallback to index.html.
export default defineConfig(({ command }) => {
  const api = process.env.VITE_API ?? (command === "build" ? "real" : "mock");
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@api-impl": path.resolve(import.meta.dirname, `src/api/impl.${api === "real" ? "real" : "mock"}.ts`),
        "@": path.resolve(import.meta.dirname, "src"),
      },
    },
    define: { "import.meta.env.VITE_API": JSON.stringify(api) },
    build: { outDir: path.resolve(import.meta.dirname, "../dist/web"), emptyOutDir: true },
    server: {
      port: 5178,
      // Against a local node (see README.md): VITE_API=real npm run dev, the node on :8080 (or API_TARGET).
      proxy: api === "real" ? Object.fromEntries(["/api", "/auth"].map((prefix) => [prefix, { target: process.env.API_TARGET ?? "http://localhost:8080", changeOrigin: false }])) : undefined,
    },
    test: { include: ["src/**/*.test.ts"] },
  };
});
