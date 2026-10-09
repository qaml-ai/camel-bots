import { defineConfig, devices } from "@playwright/test";

// E2E_PORT lets several checkouts run the suite at once; each must use its own server.
const port = Number(process.env.E2E_PORT ?? 5179);
// The tests run against a mock-mode build served by vite preview: it builds in about a second and serves no module
// on demand, so the browsers get the CPU. E2E_DEV=1 runs them against the dev server instead.
const outDir = `../dist/web-e2e-${port}`;

/** End-to-end tests against mock mode (no server, no Discord). */
export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: { baseURL: `http://localhost:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, testIgnore: /mobile|screenshots/ },
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } }, testMatch: /mobile/ },
    { name: "screenshots", use: { ...devices["Desktop Chrome"] }, testMatch: /screenshots/ },
  ],
  webServer: {
    command: process.env.E2E_DEV
      ? `npx vite --port ${port} --strictPort`
      : `npx vite build --outDir ${outDir} --emptyOutDir --logLevel error && npx vite preview --outDir ${outDir} --port ${port} --strictPort`,
    port,
    reuseExistingServer: !process.env.CI,
    env: { VITE_API: "mock" },
  },
});
