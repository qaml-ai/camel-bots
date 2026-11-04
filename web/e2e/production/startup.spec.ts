import { expect, test, type Page } from "@playwright/test";
import { TERMS_VERSION } from "../../../src/shared/legal";

const botId = "b46a89c3ff7dbf0b3";
// These must survive the callback and reload as strings, without rounding Discord's large IDs.
const guildId = "1061384544193892392";
const channelId = "1061384544193892393";
const returned = `/bots/${botId}?installed=1&guildId=${guildId}`;
const bot = {
  id: botId, name: "penny", description: "Test bot", avatarEmoji: "🐧", status: "draft",
  releasedVersion: null, bindings: [], updatedAt: "2026-10-09T12:00:00Z", draftChanged: true,
  lastActivityAt: null, app: null,
};

async function signedOut(page: Page) {
  await page.route("**/api/**", (route) => route.fulfill({ status: 401, json: { error: "signed out" } }));
}

test("the shipped build loads the sign-in page", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await signedOut(page);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
  await expect(page.locator("#startup")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("from a link with a source (the sales site's LOG IN, /?ref=nav-login), Sign in with Discord takes it to the server", async ({ page }) => {
  await signedOut(page);
  const asked: string[] = [];
  await page.route((url) => url.pathname === "/auth/discord", (route) => {
    const url = new URL(route.request().url());
    asked.push(url.pathname + url.search);
    return route.fulfill({ contentType: "text/html", body: "<p>Discord's sign-in</p>" });
  });
  const signIn = async (path: string) => {
    await page.goto(path);
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect(page.getByText("Discord's sign-in")).toBeVisible();
  };
  await signIn("/?ref=nav-login");
  // Not a source the server would keep: as without one, the address to come back to and nothing more.
  await signIn("/?ref=a%2Fb");
  await signIn("/");
  // Each carries the Terms' version the page's line agreed to (src/shared/legal.ts).
  expect(asked).toEqual([
    `/auth/discord?ref=nav-login&agree=${TERMS_VERSION}`,
    `/auth/discord?next=%2F%3Fref%3Da%252Fb&agree=${TERMS_VERSION}`,
    `/auth/discord?agree=${TERMS_VERSION}`,
  ]);
});

test("a signed-in install return opens the channel picker, and home still renders", async ({ page }) => {
  const errors: string[] = [];
  const unexpected: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === `/api/bots/${botId}/live`) return route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
    const responses: Record<string, unknown> = {
      "/api/me": { id: "test-user", name: "Rowan", avatarUrl: null },
      "/api/bots": [bot],
      "/api/teams": [],
      [`/api/bots/${botId}`]: bot,
      "/api/guilds": [{ id: guildId, name: "Test Server", iconUrl: null, canManage: true, botInstalled: true }],
      [`/api/guilds/${guildId}/channels`]: [{ id: channelId, name: "general", category: null }],
      [`/api/bots/${botId}/versions`]: [],
      [`/api/bots/${botId}/check`]: { ok: true, problems: [] },
      [`/api/bots/${botId}/next-steps`]: { needsChannel: true, voice: null },
      [`/api/bots/${botId}/preview`]: { runs: [], rev: 0 },
      [`/api/bots/${botId}/preview/schedules`]: [],
      // The test channel's copied server (docs/test-server-copy.md): the made-up one.
      [`/api/bots/${botId}/preview/server`]: { copying: null, madeUpChosen: false, choices: [] },
      [`/api/bots/${botId}/events`]: { items: [], nextCursor: null },
      [`/api/bots/${botId}/logs`]: { items: [], nextCursor: null },
      "/api/builder": { endpoint: "/builder", agentId: null, openBot: null },
      "/api/builder/budget": { dailyUsd: 50, spentUsd: 0, previewsUsd: 0 },
    };
    if (path.startsWith("/api/builder/chat")) return route.fulfill({ status: 503, json: { error: "offline" } });
    // The app telling the server it started (once a browser).
    if (path === "/api/me/booted") return route.fulfill({ status: 204 });
    if (path in responses) return route.fulfill({ json: responses[path] });
    unexpected.push(path);
    return route.fulfill({ status: 500, json: { error: "Unexpected test request" } });
  });
  // The chat can render even when its stream is unavailable; no real bot or conversation is created.
  await page.goto(returned);
  const dialog = page.getByRole("dialog", { name: "Where should penny work?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("status")).toContainText("camel bots is inTest Server");
  await expect(dialog.getByRole("button", { name: "Add penny to #general" })).toBeEnabled();
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(unexpected).toEqual([]);
  expect(errors).toEqual([]);
});

for (const path of ["/", returned]) {
  test(`blocked application assets show recovery instructions at ${path}`, async ({ page }, testInfo) => {
    await page.clock.install();
    await signedOut(page);
    const reports: unknown[] = [];
    await page.route("**/api/app-error", (route) => {
      reports.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    // Both CSS and JavaScript may be unavailable. The recovery screen must need neither.
    await page.route("**/assets/**", (route) => route.abort("blockedbyclient"));
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
    await expect(page.getByText("Check your connection, then reload the page to try again.")).toBeVisible();
    // Told to the server once the recovery screen shows (its one reload was spent first).
    await expect.poll(() => reports).toEqual([{ stage: "startup", reason: "asset", page: path === "/" ? "home" : "bot", error: null }]);
    await expect(page.locator("#startup")).toHaveCSS("background-color", "rgb(0, 0, 0)");
    if (path === "/") await page.screenshot({ path: testInfo.outputPath("startup-recovery.png") });

    await page.unroute("**/assets/**");
    await page.getByRole("link", { name: "Reload page" }).click();
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(path);
    await expect(page.locator("#startup")).toHaveCount(0);
  });
}

test("an exception before React mounts also leaves a recovery screen, and tells the server, once", async ({ page }) => {
  await page.clock.install();
  const reports: unknown[] = [];
  await page.route("**/api/app-error", (route) => {
    const request = route.request();
    reports.push({ body: request.postDataJSON(), requestedWith: request.headers()["x-requested-with"] });
    return route.fulfill({ status: 204 });
  });
  await page.route(/\/assets\/index-[^/]+\.js$/, (route) => route.fulfill({
    contentType: "text/javascript", body: 'throw new Error("Startup failed");',
  }));
  await page.goto(returned);
  await page.clock.fastForward(10_001);
  await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Reload page" })).toBeVisible();
  await expect.poll(() => reports).toEqual([
    { body: { stage: "startup", reason: "error", page: "bot", error: "Startup failed" }, requestedWith: "fetch" },
  ]);
  await page.clock.fastForward(10_001);
  expect(reports).toHaveLength(1);
});

/**
 * Someone who just made their account (no bots yet), back from Discord on the home page: the create flow shows, and the
 * server is told the app started and the step reached, also while the Terms dialog is over the page (an account made
 * without the sign-in page's button: an install link, the ChatGPT app's page). The path a new account takes, end to
 * end in the shipped build: where the watcher's funnel_drop said the steps go missing.
 */
const IPHONE = {
  viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
  userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
};
for (const [termsAgreed, phone] of [[true, false], [false, false], [true, true], [false, true]]) {
  test(`a brand-new account lands in the create flow and says so${termsAgreed ? "" : ", under the Terms dialog"}${phone ? ", on a phone" : ""}`, async ({ browser }) => {
    const context = await browser.newContext(phone ? IPHONE : {});
    const page = await context.newPage();
    const errors: string[] = [];
    const unexpected: string[] = [];
    const told: Array<{ path: string; body: unknown }> = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/api/**", (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && (path === "/api/me/booted" || path === "/api/me/create-flow")) {
        told.push({ path, body: request.postDataJSON() });
        return route.fulfill({ status: 204 });
      }
      if (path === "/api/me") return route.fulfill({ json: { id: "new-user", name: "Nova", avatarUrl: null, termsAgreed } });
      if (path === "/api/bots") return route.fulfill({ json: [] });
      if (path === "/api/teams") return route.fulfill({ json: [] });
      unexpected.push(`${request.method()} ${path}`);
      return route.fulfill({ status: 500, json: { error: "Unexpected test request" } });
    });
    await page.goto("/");
    await expect(page).toHaveURL(/\/new$/);
    await expect(page.locator("main[data-step='describe']")).toBeVisible();
    if (!termsAgreed) await expect(page.getByRole("alertdialog", { name: "Our Terms and Privacy Policy" })).toBeVisible();
    await expect.poll(() => told).toEqual([
      { path: "/api/me/booted", body: { page: "home" } },
      { path: "/api/me/create-flow", body: { step: "describe" } },
    ]);
    // Once a browser: the next visit doesn't say it again.
    await page.goto("/new");
    await expect(page.locator("main[data-step='describe']")).toBeVisible();
    await expect.poll(() => told.filter((entry) => entry.path === "/api/me/create-flow")).toHaveLength(2);
    expect(told.filter((entry) => entry.path === "/api/me/booted")).toHaveLength(1);
    expect(unexpected).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  });
}

test("a slow start says it's loading, but an ordinary load doesn't flash that", async ({ page }) => {
  await page.clock.install();
  const reports: unknown[] = [];
  await page.route("**/api/app-error", (route) => {
    reports.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  // The entry never arrives: the page stays on the startup screen.
  await page.route(/\/assets\/index-[^/]+\.js$/, () => {});
  await page.goto(returned, { waitUntil: "commit" });
  const heading = page.locator("#startup h1");
  await heading.waitFor({ state: "attached" });
  expect(await heading.evaluate((element) => getComputedStyle(element).visibility)).toBe("hidden");
  await page.clock.fastForward(801);
  await expect(page.getByRole("heading", { name: "Loading Camel…" })).toBeVisible();
  // Neither timer may wait for DOMContentLoaded: the hung module prevents that event.
  await page.clock.fastForward(10_000);
  await expect(page.getByRole("heading", { name: "Camel couldn't load" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Reload page" })).toBeVisible();
  // Told to the server: 10 seconds without the app starting, and no exception.
  await expect.poll(() => reports).toEqual([{ stage: "startup", reason: "timeout", page: "bot", error: null }]);
});
