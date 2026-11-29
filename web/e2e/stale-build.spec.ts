import { expect, test } from "@playwright/test";

/**
 * A page whose code is of another build (a deploy replaced the files, or a node of the other build answered during a
 * rolling one): its file is a 404. The page loads itself again once, at another address (`_fresh`) so the file is asked
 * for anew; if it still can't show, it says camel bots was just updated instead of the router's bare error.
 */

// The bot page's own file, named after its source (router.tsx imports it by name): a file the bundler shares between
// pages is named by whichever pages share it, and a test that waits on a name no build has passes by showing the page.
// Its name and an 8-character hash, nothing between: bot-page-places-<hash>.js (src/shared/bot-page-places.ts) is part
// of the app's own start, and with that file missing the app can't start at all (index.html's own screen says so).
const chunk = /\/assets\/bot-page-[\w-]{8}\.js$/;
const missing = { status: 404, body: "not found", headers: { "cache-control": "no-store" } };

test("a code file of another build: the page loads again once, then shows or says camel bots was updated", async ({ page, browserName }) => {
  let misses = 1;
  const loads: string[] = [];
  page.on("framenavigated", (frame) => frame === page.mainFrame() && loads.push(frame.url()));
  await page.route(chunk, (route) => (misses-- > 0 ? route.fulfill(missing) : route.continue()));
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  // Loaded again, the page shows. Safari's engine ("Importing a module script failed.") may keep the failed import
  // for the tab even so: then the page says what happened, with Load it again, rather than loading again for ever.
  const shown = page.getByRole("heading", { level: 2, name: "penny", exact: true });
  const updated = page.getByRole("alert").getByRole("heading", { name: "camel bots was just updated" });
  await expect(browserName === "webkit" ? shown.or(updated) : shown).toBeVisible({ timeout: 15_000 });
  expect(misses, "the build has no such file: the page was never missing one").toBeLessThan(1);
  // Loaded again once at most (Chrome's own second ask may already find the file), and the address is the page's own
  // again.
  const again = new Set(loads.filter((url) => url.includes("_fresh=")));
  expect(again.size).toBe(browserName === "webkit" ? 1 : again.size);
  expect(again.size).toBeLessThanOrEqual(1);
  await expect(page).not.toHaveURL(/_fresh/);
});

test("still missing after loading again: it says camel bots was updated, without loading again for ever", async ({ page }) => {
  const loads: string[] = [];
  page.on("framenavigated", (frame) => frame === page.mainFrame() && loads.push(frame.url()));
  await page.route(chunk, (route) => route.fulfill(missing));
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await expect(page.getByRole("alert").getByRole("heading", { name: "camel bots was just updated" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: "Load it again" })).toBeVisible();
  const settled = loads.length;
  await page.waitForTimeout(1500);
  expect(loads.length).toBe(settled);
});
