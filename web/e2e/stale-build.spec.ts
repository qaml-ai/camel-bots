import { expect, test } from "@playwright/test";

/**
 * A page whose code is of another build (a deploy replaced the files, or a node of the other build answered during a
 * rolling one): its file is a 404. The page loads itself again once; if the file is still missing, it says what
 * happened instead of the router's bare error.
 */

test("a code file of another build: the page loads again and shows; still missing, it says camel bots was updated", async ({ page }) => {
  let misses = 1;
  await page.route(/\/assets\/add-to-discord-[^/]+\.js$/, (route) => (misses-- > 0 ? route.fulfill({ status: 404, body: "not found" }) : route.continue()));
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 2, name: "penny", exact: true })).toBeVisible();

  await page.unroute(/\/assets\/add-to-discord-[^/]+\.js$/);
  await page.route(/\/assets\/add-to-discord-[^/]+\.js$/, (route) => route.fulfill({ status: 404, body: "not found" }));
  // A fresh tab of the same browser: the reload a moment ago doesn't count against it.
  const fresh = await page.context().newPage();
  await fresh.route(/\/assets\/add-to-discord-[^/]+\.js$/, (route) => route.fulfill({ status: 404, body: "not found" }));
  await fresh.goto("/bots/bot_penny?mock=seeded&fast");
  await expect(fresh.getByRole("alert").getByRole("heading", { name: "camel bots was just updated" })).toBeVisible({ timeout: 15_000 });
  await expect(fresh.getByRole("button", { name: "Load it again" })).toBeVisible();
});
