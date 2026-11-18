import { expect, test } from "@playwright/test";

/**
 * A recorded page (`?mockPages=replay-<module>`, src/api/mock/pages-replay.ts): moderation's, answered by its real
 * handlers' recorded answers, opens on bot_mochi with its title and rows, and nothing goes wrong in the console. The
 * pictures of recorded pages are e2e/replay-screenshots.spec.ts's.
 */

// The page's pictures go through its image proxy, which the mock has no server for: a blank picture, so nothing here
// reaches the network and a failed image doesn't count as a console error.
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==", "base64");

test("the recorded moderation page opens on bot_mochi with its rows and no console error", async ({ page }) => {
  const errors: string[] = [];
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/pages/img?*", route => route.fulfill({ status: 200, contentType: "image/png", body: PIXEL }));
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=replay-moderation&page=moderation");
  await expect(page.getByRole("heading", { name: "Moderation", level: 2 })).toBeVisible();
  const panel = page.locator(".dash-tab-panel");
  await expect(panel.locator("ul.dash-list > li.dash-item").first()).toBeVisible();
  await expect(panel.locator(".dash-skel")).toHaveCount(0);
  await expect(panel.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(errors).toEqual([]);
});
