import { expect, test, type Page } from "@playwright/test";

/** The chat with camel-builder on a phone: the chat fills the page, and Try opens the test channel over it. */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

test("phone: the chat alone, Try opens the bot's test channel full screen, and back", async ({ page }) => {
  await page.goto("/?ui=discord&mock=seeded&fast");
  await expect(box(page)).toBeVisible();
  await expect(panel(page, "penny")).toBeHidden();
  await noSideScroll(page);

  // No Enter that sends on a phone: the Send button does.
  await box(page).tap();
  await box(page).fill("@quizzy add a leaderboard");
  await page.getByRole("button", { name: "Send" }).tap();
  await expect(box(page)).toHaveValue("");
  await expect(page.getByText('Updated @quizzy as you asked ("add a leaderboard")')).toBeVisible();
  await noSideScroll(page);

  await page.getByRole("button", { name: "Try quizzy in its test channel" }).tap();
  const channel = panel(page, "quizzy");
  await expect(channel).toBeVisible();
  const area = (await channel.boundingBox())!;
  expect(area).toMatchObject({ x: 0, y: 0, width: 390 });
  await expect(channel.getByRole("heading", { name: "Welcome to #try-quizzy!" })).toBeVisible();
  await noSideScroll(page);

  // Another bot, from its picker.
  await channel.getByRole("button", { name: /Pick a bot to test/ }).tap();
  await page.getByRole("menuitem", { name: /mochi/ }).tap();
  await expect(panel(page, "mochi")).toBeVisible();
  await panel(page, "mochi").getByRole("button", { name: "Back to the chat" }).tap();
  await expect(panel(page, "mochi")).toBeHidden();
  await expect(box(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Try mochi in its test channel" })).toBeVisible();
});

test("phone: a card's buttons and the suggestions fit", async ({ page }) => {
  await page.goto("/?ui=discord&mock=seeded&fast");
  await box(page).tap();
  await box(page).pressSequentially("@");
  await expect(page.getByRole("listbox", { name: "Bots matching @" }).getByRole("option")).toHaveCount(3);
  await noSideScroll(page);
  await box(page).fill("@mochi publish it");
  await page.getByRole("button", { name: "Send" }).tap();
  const publish = page.getByRole("button", { name: "Publish" });
  await expect(publish).toBeVisible();
  const button = (await publish.boundingBox())!;
  expect(button.x + button.width).toBeLessThanOrEqual(390);
  await noSideScroll(page);
  await publish.tap();
  await expect(page.getByText("You published v3")).toBeVisible();
});
