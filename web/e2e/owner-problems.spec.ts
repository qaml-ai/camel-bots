import { expect, test, type Page } from "@playwright/test";

/**
 * Home's banner of the person's bots that are down (GET /api/me/problems, the owner notices' incidents): the cause and
 * the one-step fix, not dismissable while down, back online once fixed, then dismissable; nothing when nothing is wrong.
 */

const banner = (page: Page) => page.getByRole("region", { name: "Problems with your bots" });
const token = (appId: string) => `${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`;

test("nothing shows when nothing is wrong", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(page.getByRole("log", { name: "Messages with camel-builder" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test("each bot that's down, with its cause and fix; dismissable only once it's back", async ({ page }) => {
  await page.goto("/?mock=problems&fast");
  await expect(banner(page).getByText(/^@pebble has been offline for .+: Discord stopped accepting Pebble's token \(it was reset\)\./)).toBeVisible();
  await expect(banner(page).getByText(/^@juniper has been offline for .+: its Discord app .+ is turned off\./)).toBeVisible();
  // nimbus's app isn't in its server yet: its own page says so; the bot isn't down.
  await expect(banner(page).getByText(/@nimbus/)).toHaveCount(0);
  await expect(banner(page).getByRole("button", { name: /^Dismiss/ })).toHaveCount(0);
  await expect(banner(page).getByRole("link", { name: "Switch app" })).toHaveAttribute("href", "/bots/bot_juniper");

  // The fix is one click: the bot's page with its token card open.
  await banner(page).getByRole("link", { name: "Paste a new token" }).click();
  await expect(page).toHaveURL(/\/bots\/bot_pebble\?fix=token$/);
  const field = page.getByLabel("Bot token");
  await expect(field).toBeFocused();
  await field.fill(token("1300000000000000077"));
  await expect(page.getByText("New token saved. pebble is answering again.")).toBeVisible();

  // Home again: back online, and now it can be dismissed; juniper's still can't.
  await page.getByRole("link", { name: /^camel-builder/ }).click();
  const back = banner(page).getByText("@pebble is back online.");
  await expect(back).toBeVisible();
  await expect(banner(page).getByRole("button", { name: /^Dismiss/ })).toHaveCount(1);
  await banner(page).getByRole("button", { name: "Dismiss: @pebble is back online." }).click();
  await expect(back).toHaveCount(0);
  await expect(banner(page).getByText(/^@juniper/)).toBeVisible();
  // It stays dismissed.
  await page.reload();
  await expect(banner(page).getByText(/^@juniper/)).toBeVisible();
  await expect(banner(page).getByText(/@pebble/)).toHaveCount(0);
});
