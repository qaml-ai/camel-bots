import { expect, test } from "@playwright/test";

/**
 * A bot's page with unsaved edits on its Settings tab: another tab, closing a row's window or leaving the page is held
 * back, as Discord's own settings hold back leaving them. The unsaved changes bar turns red, shakes and says what to
 * do, and nothing moves until Save or Reset. The tab is one Discord settings list: Name is the only block with a bar
 * on the tab itself; every other block with edits is a row that opens a window with its own bar.
 */

test("an unsaved name holds a tab press back: the bar shakes and says what to do, the edit stays, and after Reset the tabs work", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  const panel = page.getByRole("tabpanel");
  const bar = panel.locator(".dash-save-box");
  // Nothing unsaved: a tab opens at once.
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tab", { name: "Channels" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Settings" }).click();

  // The name's Save is the bar's: no button beside the field.
  const name = panel.getByLabel("Name", { exact: true });
  await name.fill("mochi-two");
  await expect(panel.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
  await expect(panel.getByText("You have unsaved changes.", { exact: true })).toBeVisible();
  await expect(panel.locator(".dash-save")).toHaveCount(1);
  await page.getByRole("tab", { name: "Activity" }).click();
  // No confirm: the bar asks for attention instead, and says what to do.
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(bar).toContainText("Save or reset your changes first.");
  await expect(page.getByRole("alert").filter({ hasText: "Save or reset your changes first." })).toHaveCount(1);
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  await expect(name).toHaveValue("mochi-two");
  // The focus came to the pressed tab, and that alone opens nothing; its Enter is held back too.
  await expect(page.getByRole("tab", { name: "Activity" })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  // Its sentence goes back once the red has eased.
  await expect(bar).not.toHaveAttribute("data-asked", "");
  await expect(bar).toContainText("You have unsaved changes.");

  // Reset: the name is back, the bar goes, and the tabs work again.
  await panel.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(name).toHaveValue("mochi");
  await expect(bar).toHaveCount(0);
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
});

test("a name that can't be saved: the bar's Save sends nothing and the field takes the focus; Enter saves a good one", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  const panel = page.getByRole("tabpanel");
  const name = panel.getByLabel("Name", { exact: true });
  await name.fill("quizzy");
  await expect(panel.getByRole("alert")).toHaveText("You already have a bot called quizzy.");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await panel.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(name).toBeFocused();
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await name.fill("mochi-two");
  await name.press("Enter");
  await expect(page.getByText("Renamed to mochi-two")).toBeVisible();
  await expect(panel.locator(".dash-save")).toHaveCount(0);
  // The row starts again with the new name, and its field keeps the focus.
  await expect(panel.getByLabel("Name", { exact: true })).toBeFocused();
});

test("Look in Discord: a row that opens a window with its own bar; unsaved words hold back closing it and Remove look, and the tab never shows two bars", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings");
  const panel = page.getByRole("tabpanel");
  // A name typed on the tab first: its bar, the tab's only one.
  await panel.getByLabel("Name", { exact: true }).fill("mochi-two");
  await panel.getByRole("button", { name: "Look in Discord" }).click();
  const look = page.getByRole("dialog", { name: "Look in Discord" });
  const about = look.getByLabel("About me");
  await about.fill("Rolls dice, and keeps score.");
  // The window's bar is in the window; the tab still has one.
  await expect(look.locator(".dash-save")).toHaveCount(1);
  await expect(look.locator(".dash-save")).toHaveText(/^You have unsaved changes\./);
  await expect(panel.locator(".dash-save")).toHaveCount(1);
  // Removing the look saves something else, and the form would start again from what is saved: held back.
  await look.getByRole("button", { name: "Remove mochi's look" }).click();
  await expect(look.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
  await expect(about).toHaveValue("Rolls dice, and keeps score.");
  // Closing the window: held back too (its cross, Escape).
  await look.getByRole("button", { name: "Close window" }).click();
  await expect(look).toBeVisible();
  await about.press("Escape");
  await expect(look).toBeVisible();

  // Save changes saves its own; then the window closes, and the tab's name is still unsaved.
  await look.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByText("mochi's look is saved")).toBeVisible();
  await expect(look.locator(".dash-save")).toHaveCount(0);
  await expect(about).toHaveValue("Rolls dice, and keeps score.");
  await look.getByRole("button", { name: "Close window" }).click();
  await expect(look).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Look in Discord" })).toBeFocused();
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  await panel.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tab", { name: "Channels" })).toHaveAttribute("aria-selected", "true");
});

test("leaving the page with an unsaved name: the rail, Build and the browser's back are held back; a reload asks the browser's way", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
  await rail.getByRole("link", { name: /^mochi,/ }).click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  const bar = panel.locator(".dash-save-box");
  await panel.getByLabel("Name", { exact: true }).fill("mochi-two");

  // The rail: the page stays, the bar shakes.
  await rail.getByRole("link", { name: /^quizzy,/ }).click();
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue("mochi-two");
  // The header's Build: the same, and the chat isn't opened.
  await page.getByRole("button", { name: "Build mochi in the chat" }).click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  // The browser's back: the same.
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue("mochi-two");
  // Settings over the page keeps the page: it opens.
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toHaveCount(0);
  await expect(panel.getByLabel("Name", { exact: true })).toHaveValue("mochi-two");

  // A reload or closing the tab: the browser's own question.
  const asked = page.waitForEvent("dialog");
  await page.close({ runBeforeUnload: true });
  const dialog = await asked;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
});

test("the browser's back to this page on another tab is held back too: the tab and the address stay as they are until Reset", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=other-server&fast&tab=channels");
  const panel = page.getByRole("tabpanel");
  const tab = (name: string) => page.getByRole("tab", { name });
  // A link to Share on this page: a new place in the history, after one that names Channels.
  await panel.getByRole("link", { name: "Open Share" }).click();
  await expect(tab("Share")).toHaveAttribute("aria-selected", "true");
  await tab("Settings").click();
  await expect(page).not.toHaveURL(/[?&]tab=/);
  const name = panel.getByLabel("Name", { exact: true });
  await name.fill("mochi-two");

  // Back would open Channels, and the name would go with Settings: the bar shakes, and the tab and the address stay.
  await page.evaluate(() => history.back());
  await expect(panel.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
  await expect(tab("Settings")).toHaveAttribute("aria-selected", "true");
  await expect(name).toHaveValue("mochi-two");
  await expect(page).not.toHaveURL(/[?&]tab=/);

  // After Reset, back goes there.
  await panel.getByRole("button", { name: "Reset", exact: true }).click();
  await page.evaluate(() => history.back());
  await expect(tab("Channels")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/[?&]tab=channels/);
});

test("signing out leaves the page whatever is unsaved: there is nobody left to save it for", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await page.getByRole("tabpanel").getByLabel("Name", { exact: true }).fill("mochi-two");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await page.getByRole("menuitem", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL(/^[^?]*\/\/[^/]+\/(\?.*)?$/);
  await expect(page.getByRole("button", { name: "Sign in with Discord" }).first()).toBeVisible();
});

test("Reset first, then the rail leaves; deleting the bot leaves even with a name typed", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  const panel = page.getByRole("tabpanel");
  await panel.getByLabel("Name", { exact: true }).fill("mochi-two");
  await panel.getByRole("button", { name: "Reset", exact: true }).click();
  await page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^quizzy,/ }).click();
  await expect(page).toHaveURL(/\/bots\/bot_quizzy/);

  // Deleting goes home whatever is unsaved: there is nothing left to save it to.
  await page.getByRole("tab", { name: "Settings" }).click();
  await panel.getByLabel("Name", { exact: true }).fill("quizzy-two");
  await panel.getByRole("button", { name: "Pause, download or delete" }).click();
  await page.getByRole("dialog", { name: "Pause, download or delete" }).getByRole("button", { name: "Delete", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Delete quizzy?" });
  await confirm.getByLabel(/Type quizzy/).fill("quizzy");
  await confirm.getByRole("button", { name: "Delete quizzy" }).click();
  await expect(page.getByText("quizzy is deleted")).toBeVisible();
  await expect(page).toHaveURL(/\/(\?.*)?$/);
});
