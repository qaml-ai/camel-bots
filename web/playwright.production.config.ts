import { defineConfig, devices } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 5187);
const outDir = `../dist/web-production-${port}`;

/** Exercise the shipped bundle and real API client, with HTTP responses supplied by the tests. */
export default defineConfig({
  testDir: "e2e/production",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: { ...devices["Desktop Chrome"], baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure" },
  webServer: {
    command: `npx vite build --outDir ${outDir} --emptyOutDir --logLevel error && npx vite preview --host 127.0.0.1 --outDir ${outDir} --port ${port} --strictPort`,
    port,
    env: { VITE_API: "real" },
  },
});
