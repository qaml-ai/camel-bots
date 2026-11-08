import { expect, test } from "@playwright/test";

/**
 * Settings → Sharing (src/api/sharing.ts): share a bot, make its invite link (shown once), stop sharing; and on a shared
 * bot, Activity says who asked its manager agent for what, never their words.
 */

test("Settings → Sharing: share it, make an invite link, see who works on it, then stop sharing", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  // Before sharing, and before its invite link: what sharing lets people do with its secrets and data.
  const trust = "People you share this bot with can change its code, and their code can use the bot's secrets and its data. Only share it with people you trust.";
  await expect(panel.getByText(trust)).toBeVisible();
  await panel.getByRole("button", { name: "Share this bot" }).click();
  await expect(panel.getByText(trust)).toBeVisible();
  await expect(panel.getByText("People with the invite link can join.", { exact: false })).toBeVisible();
  await panel.getByRole("button", { name: "Make an invite link" }).click();
  await expect(panel.getByRole("textbox", { name: "Invite link" })).toHaveValue(/\/join\//);
  await expect(panel.getByText("Copy it now: it isn't shown again.")).toBeVisible();
  await expect(panel.getByRole("list", { name: "People working on it" })).toContainText("Rowan");
  await panel.getByRole("button", { name: "Stop sharing" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Stop sharing mochi?" });
  await expect(dialog).toContainText("Its code and versions stay.");
  await dialog.getByRole("button", { name: "Stop sharing" }).click();
  await expect(panel.getByRole("button", { name: "Share this bot" })).toBeVisible();
});

test("a shared bot's Activity: who asked for what and how it's going, with each change's one line once it's done", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi");
  const list = page.getByRole("tabpanel").getByText("Who's working on what").locator("..");
  await expect(list).toContainText("Sam · Working on it");
  await expect(list).toContainText("Added /roll with any number of sides.");
  await expect(list).toContainText("Working toward: A dice bot with a leaderboard");
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByRole("tabpanel").getByRole("list", { name: "People working on it" })).toContainText("Sam");
});
