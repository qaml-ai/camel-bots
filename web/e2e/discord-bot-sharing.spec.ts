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

test("\"Let people use it\" on an empty Editors tab goes to Share's \"Let people use mochi\" row", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  // Not in Settings any more: it has its own tab.
  await page.getByRole("tab", { name: /^Settings/ }).click();
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toHaveCount(0);
  await page.getByRole("tab", { name: /^Share/ }).click();
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toBeVisible();
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Let people use it" }).click();
  await expect(page.getByRole("tab", { name: /^Share/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toBeInViewport();
  await expect(page.getByRole("heading", { name: "Let people use mochi" })).toBeFocused();
});

test("Share, on its own app with one database and pages: says they stay hidden in servers you don't own; not on Camel's app", async ({ page }) => {
  const line = "In servers you don't own, its pages stay hidden. It keeps one set of data for all its servers.";
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await page.getByRole("tab", { name: /^Share/ }).click();
  await expect(page.getByRole("tabpanel").getByText(line)).toBeVisible();
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: /^Share/ }).click();
  await expect(page.getByRole("tabpanel").getByText("Let people use mochi")).toBeVisible();
  await expect(page.getByRole("tabpanel").getByText(line)).toHaveCount(0);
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

test("who changed what: a layer under the Editors tab, newest first by name and @username, older changes on asking", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi&mockHistory=busy");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  const panel = page.getByRole("tabpanel");
  // Not on the tab itself: one row that opens it.
  await expect(panel.getByText("renamed it")).toHaveCount(0);
  await panel.getByRole("button", { name: "Who changed what" }).click();
  const dialog = page.getByRole("dialog", { name: "Who changed what" });
  await expect(dialog.getByRole("listitem").first()).toContainText("Rowan added it to #general in Cozy Corner");
  await expect(dialog).toContainText("Sam renamed it from mochi to mochi-dice");
  // The stranger, by name and @username, and who removed them.
  await expect(dialog).toContainText("nova ✦ renamed it from mochi to raided-by-nova");
  await expect(dialog).toContainText("@nova_tt");
  await expect(dialog).toContainText("Rowan removed nova ✦ as an editor");
  const rows = await dialog.getByRole("listitem").count();
  await dialog.getByRole("button", { name: "Show older changes" }).click();
  await expect.poll(() => dialog.getByRole("listitem").count()).toBeGreaterThan(rows);
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("button", { name: "Who changed what" })).toBeFocused();
});

test("who changed what, as an editor: no owner's editor links, no secret names", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi&mockRole=collaborator");
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Who changed what" }).click();
  const dialog = page.getByRole("dialog", { name: "Who changed what" });
  await expect(dialog).toContainText("Sam saved a secret");
  await expect(dialog).not.toContainText("DICE_API_KEY");
  await expect(dialog).not.toContainText("editor link");
});
