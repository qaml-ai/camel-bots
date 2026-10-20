import { expect, test } from "@playwright/test";

/** The camelAI community card on a phone: it fits at 375 px with no sideways scroll, Join full width, × in reach. */

test.use({ viewport: { width: 375, height: 812 } });

test("phone: the card fits, under the bot's header", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&mockCommunity=shown&fast");
  const card = page.getByRole("region", { name: "Your bot is live 🎉" });
  await expect(card).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const box = (await card.boundingBox())!;
  const join = (await card.getByRole("link", { name: "Join the camelAI Discord" }).boundingBox())!;
  // The width of the card inside its padding.
  expect(join.width).toBeGreaterThan(box.width - 40);
  await expect(card.getByRole("button", { name: "Dismiss" })).toBeInViewport();
  if (process.env.COMMUNITY_SHOTS) await page.screenshot({ path: `${process.env.COMMUNITY_SHOTS}/community-card-mobile.png` });
  await card.getByRole("button", { name: "Dismiss" }).tap();
  await expect(card).toHaveCount(0);
});
