import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's shell on a phone: the rail stays, as in the prototype, except while making a bot. */

test.use({ viewport: { width: 375, height: 812 } });

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

test("phone: the rail works by tap, leaves no tooltip behind, and steps aside while making a bot", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  const mochi = rail(page).getByRole("link", { name: /^mochi,/ });
  await expect(mochi).toBeVisible();
  await noSideScroll(page);

  // A tap focuses the icon too: no tooltip may show for it, not even for a moment.
  const tooltips = await page.evaluateHandle(() => {
    const seen = { count: 0 };
    new MutationObserver(() => {
      if (document.querySelector("[role=tooltip]")) seen.count++;
    }).observe(document.body, { childList: true, subtree: true });
    return seen;
  });
  await mochi.tap();
  await expect(page).toHaveURL(/\/bots\/bot_mochi$/);
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
  await expect(mochi).toHaveAttribute("aria-current", "page");
  await expect(mochi).toBeFocused();
  expect(await tooltips.evaluate((seen) => seen.count)).toBe(0);
  await noSideScroll(page);

  const avatar = rail(page).getByRole("button", { name: "Rowan: your account" });
  await avatar.tap();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await expect(menu).toContainText("rowan@example.com");
  await expect(rail(page).getByRole("combobox")).toHaveCount(0);
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // Making a bot is a full-screen sheet on phones.
  await rail(page).getByRole("link", { name: "Make a new bot" }).tap();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await noSideScroll(page);
  await page.getByRole("link", { name: "Close" }).tap();
  await expect(rail(page)).toBeVisible();
});

test("phone: when your bots don't load, home says so, with Try again, and fits", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockBots=fail");
  await expect(page.getByRole("alert").filter({ hasText: "Your bots didn't load." })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("main").getByRole("button", { name: "Try again" })).toBeInViewport();
  await noSideScroll(page);
});
