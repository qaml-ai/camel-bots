import { expect, test } from "@playwright/test";

/** The owner's Page tab on a phone: one column, tables as stacked cards, no side scroll. */

test.use({ viewport: { width: 375, height: 812 } });

test("phone: the leaderboard and the tickets fit at 375 px", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Page", exact: true }).tap();
  const region = page.getByRole("region", { name: "Page", exact: true });
  await expect(region.getByRole("cell", { name: "@mika" })).toBeVisible();
  // The row is a card: each cell carries its column's label.
  await expect(region.locator('td[data-label="Player"]').first()).toBeVisible();
  await expect(region.getByRole("img", { name: "Points per day" })).toBeVisible();
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(await fits()).toBe(true);
  // The chart takes the container's width, not a fixed one.
  const box = await region.getByRole("img", { name: "Points per day" }).boundingBox();
  expect(box!.width).toBeLessThanOrEqual(375);
  await region.getByLabel("Page", { exact: true }).selectOption({ label: "Tickets" });
  await expect(region.getByText("Ban appeal")).toBeVisible();
  expect(await fits()).toBe(true);
  await page.screenshot({ path: "/tmp/page-tab-mobile.png", fullPage: true });
});
