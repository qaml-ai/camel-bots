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
  use: { baseURL: `http://127.0.0.1:${port}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } }, testIgnore: /mobile|screenshots|production\// },
    { name: "mobile", use: { ...devices["Pixel 7"], viewport: { width: 390, height: 844 } }, testMatch: /mobile/ },
    { name: "screenshots", use: { ...devices["Desktop Chrome"] }, testMatch: /screenshots/ },
    // Safari's engine (and Discord's in-app browser on iOS): what loads a page's code and returns from Discord. Only with
    // E2E_WEBKIT=1, after npx playwright install webkit: on CI it would need system packages installed each run.
    ...(process.env.E2E_WEBKIT ? [{ name: "webkit", use: { ...devices["Desktop Safari"], viewport: { width: 1440, height: 900 } }, testMatch: /stale-build|discord-chat-release|discord-bot-page\.spec/,
      grep: /code file of another build|still missing|Add to Discord, always in the header|client secret makes Add to Discord|save offers Publish|Not now closes|already in Discord/ }] : []),
  ],
  webServer: {
    command: process.env.E2E_DEV
      ? `npx vite --host 127.0.0.1 --port ${port} --strictPort`
      : `npx vite build --outDir ${outDir} --emptyOutDir --logLevel error && npx vite preview --outDir ${outDir} --host 127.0.0.1 --port ${port} --strictPort`,
    // Sprites resolve localhost to a private IPv6 address; use the same loopback for server and readiness checks.
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: !process.env.CI,
    env: { VITE_API: "mock" },
  },
});
