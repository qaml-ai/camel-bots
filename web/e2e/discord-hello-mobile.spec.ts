import { expect, test } from "@playwright/test";

/** A bot's hello on the "added to Discord" screen, on a phone: it fits at 375 px with no sideways scroll, its buttons in reach. */

test.use({ viewport: { width: 375, height: 812 } });

test("phone: the hello fits on the success screen, and Post it works", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add" }).tap();
  await page.getByRole("combobox", { name: "Server" }).selectOption({ label: "Dice Goblins" });
  await page.getByRole("button", { name: "Authorize" }).tap();
  await page.getByRole("dialog", { name: "Where should penny work?" }).getByRole("button", { name: "Add penny to #tavern" }).tap();
  const offer = page.getByRole("dialog").getByRole("region", { name: "Want penny to say hi so your group knows it's there?" });
  await expect(offer).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const box = (await offer.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  await offer.getByRole("button", { name: "Post it" }).scrollIntoViewIfNeeded();
  if (process.env.HELLO_SHOTS) await page.screenshot({ path: `${process.env.HELLO_SHOTS}/hello-success-screen-mobile.png` });
  await offer.getByRole("button", { name: "Post it" }).tap();
  await expect(page.getByRole("dialog").getByText("penny said hi in #tavern.")).toBeVisible();
});
