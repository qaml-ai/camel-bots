import { expect, test } from "@playwright/test";

/**
 * The Editors tab (src/pages/discord/bot/sharing.tsx): add an editor by Discord username (a named, one-use link), the
 * member-list groups, New link / Cancel / Remove; the join page's states; and on a shared bot, Activity says who asked
 * its manager agent for what, never their words.
 */

test("Editors tab: add an editor by username, the link says who can use it, then Cancel link", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  const panel = page.getByRole("tabpanel");
  await panel.getByRole("button", { name: "Add an editor" }).click();
  const dialog = page.getByRole("dialog", { name: "Add an editor" });
  const field = dialog.getByRole("textbox", { name: "Their Discord username" });
  // A display name is not a username.
  await field.fill("Lu Codes");
  await expect(dialog.getByRole("alert")).toContainText("That looks like a display name");
  await expect(dialog.getByRole("button", { name: "Create link" })).toBeDisabled();
  await field.fill("lu.codes");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Create link" }).click();
  const made = page.getByRole("dialog", { name: "Send this link to @lu.codes" });
  await expect(made.getByRole("textbox", { name: "The link for @lu.codes" })).toHaveValue(/\/join\//);
  await expect(made).toContainText("It works once, only for them");
  await made.getByRole("button", { name: "Done" }).click();
  // They wait under LINKS until they use it.
  const links = panel.getByRole("list", { name: /^Links — 1/ });
  await expect(links).toContainText("lu.codes");
  await expect(links).toContainText("Waiting");
  await panel.getByRole("button", { name: "Cancel the link for @lu.codes" }).click();
  await expect(panel.getByRole("list", { name: /^Links/ })).toHaveCount(0);
  await expect(panel.getByText("lu.codes")).toHaveCount(0);
});

test("Editors tab: owner, editors and links; Remove asks first; New link replaces a waiting link", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi&mockInvites=pending,ended");
  await expect(page.getByRole("tab", { name: /^Editors/ })).toContainText("1");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("list", { name: "Owner" })).toBeVisible();
  const editors = panel.getByRole("list", { name: "Editors — 1" });
  await expect(editors).toContainText("Sam");
  const links = panel.getByRole("list", { name: "Links — 2" });
  await expect(links).toContainText("leo_builds");
  await expect(links).toContainText("kit_rolls");
  await expect(links).toContainText("Waiting");
  await expect(links).toContainText("Link ended");
  // New link on the waiting row.
  await panel.getByRole("button", { name: "New link for @leo_builds" }).click();
  const made = page.getByRole("dialog", { name: "Send this link to @leo_builds" });
  await expect(made).toContainText("Their old link doesn't work anymore.");
  await made.getByRole("button", { name: "Done" }).click();
  // Remove an editor, through its confirm.
  await panel.getByRole("button", { name: "Remove Sam" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Remove Sam from mochi?" });
  await expect(confirm).toContainText("They lose access now.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(panel.getByRole("list", { name: /^Editors/ })).toHaveCount(0);
});

test("\"Let people use it\" on an empty Editors tab goes to Settings' \"Let people use mochi\" row", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: /^Settings/ }).click();
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toBeVisible();
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Let people use it" }).click();
  await expect(page.getByRole("tab", { name: /^Settings/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toBeInViewport();
});

test("the join page: an invite for you can be accepted; one for someone else says so and keeps the bot's name private", async ({ page }) => {
  await page.goto("/join/abc?mock=seeded&fast&mockInvite=ok");
  await expect(page.getByText("invited you to help build")).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept invite" })).toBeVisible();
  await page.goto("/join/abc?mock=seeded&fast&mockInvite=not_for_you");
  await expect(page.getByText("This invite isn't for you")).toBeVisible();
  await expect(page.getByText("mochi")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Accept invite" })).toHaveCount(0);
});

test("a shared bot's Activity: who asked for what and how it's going, with each change's one line once it's done", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi");
  const list = page.getByRole("tabpanel").getByText("Who's working on what").locator("..");
  await expect(list).toContainText("Sam · Working on it");
  await expect(list).toContainText("Added /roll with any number of sides.");
  await expect(list).toContainText("Working toward: A dice bot with a leaderboard");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await expect(page.getByRole("tabpanel").getByRole("list", { name: "Editors — 1" })).toContainText("Sam");
});
