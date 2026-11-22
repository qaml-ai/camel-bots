import { expect, test, type Page } from "@playwright/test";

async function open(page: Page, extra = "", server = "Dice Goblins") {
  await page.goto(`/?mock=looks&fast${extra}`);
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "Server settings", exact: true }).click();
  await dialog.getByRole("button", { name: server, exact: true }).click();
  return dialog;
}

test("a manager opens another owner's member page with fixed server context and manager actions", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "goblin-gm", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Leaderboard" })).toBeVisible();
  await expect(dialog.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(dialog.getByLabel("Server", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Preview", exact: true })).toHaveCount(0);
  await dialog.getByRole("tab", { name: "Manage", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Reset this week" })).toBeVisible();
  await expect(dialog.getByLabel("Greeting", { exact: true })).toBeVisible();
  await expect(dialog.getByLabel("Owner note", { exact: true })).toHaveCount(0);
  // The dashboard's own rows: no "override" box to tick first. A change brings the unsaved bar; saving takes the bar
  // away, keeps the value for this server, and the row then offers the way back to the bot's default, in
  // Configuration's words.
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Greeting", { exact: true }).fill("Hello Dice Goblins");
  await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("Greeting", { exact: true })).toHaveValue("Hello Dice Goblins");
  await expect(dialog.getByRole("button", { name: "Use bot default for Greeting", exact: true })).toHaveText("Use bot default");
  // The page picker is the dashboard's own drop-down, with the open page's title on it.
  const picker = dialog.getByRole("combobox", { name: "Page", exact: true });
  await expect(picker).toHaveText("Leaderboard");
  await picker.click();
  await page.getByRole("option", { name: "Tickets", exact: true }).click();
  await expect(picker).toHaveText("Tickets");
  await expect(dialog.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
});

test("unsaved settings: another page is held back and the bar shakes; after Reset it goes, and a page that was left holds nothing back", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "goblin-gm", exact: true }).click();
  await dialog.getByRole("tab", { name: "Manage", exact: true }).click();
  const greeting = dialog.getByLabel("Greeting", { exact: true });
  await greeting.fill("Hello Dice Goblins");
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toBeVisible();
  const picker = dialog.getByRole("combobox", { name: "Page", exact: true });
  const bar = dialog.locator(".dash-save-box");
  // Discord's way: no confirm, the bar turns red and says what to do, and the page stays with what was typed.
  await picker.click();
  await page.getByRole("option", { name: "Tickets", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(bar).toContainText("Save or reset your changes first.");
  await expect(picker).toHaveText("Leaderboard");
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  // Reset: the other page opens.
  await dialog.getByRole("button", { name: "Reset", exact: true }).click();
  await picker.click();
  await page.getByRole("option", { name: "Tickets", exact: true }).click();
  await expect(picker).toHaveText("Tickets");
  await expect(dialog.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
  // The Settings that were left took what they said with them: the way back goes at once.
  await dialog.getByRole("button", { name: "Bots in Dice Goblins", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "goblin-gm", exact: true })).toBeVisible();
});

test("unsaved settings: the way back is held back, the bar shakes, and after Save it goes", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "goblin-gm", exact: true }).click();
  await dialog.getByRole("tab", { name: "Manage", exact: true }).click();
  const greeting = dialog.getByLabel("Greeting", { exact: true });
  await greeting.fill("Hello Dice Goblins");
  const back = dialog.getByRole("button", { name: "Bots in Dice Goblins", exact: true });
  const bar = dialog.locator(".dash-save-box");
  await back.click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(page.getByRole("alert").filter({ hasText: "Save or reset your changes first." })).toHaveCount(1);
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  await expect(dialog.getByRole("button", { name: "goblin-gm", exact: true })).toHaveCount(0);
  // Escape (closing Settings) is held back too, and Settings stays open.
  await greeting.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await back.click();
  await expect(dialog.getByRole("button", { name: "goblin-gm", exact: true })).toBeVisible();
});

test("unsaved settings: closing Settings, another section or the browser's back is held back", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "goblin-gm", exact: true }).click();
  await dialog.getByRole("tab", { name: "Manage", exact: true }).click();
  const greeting = dialog.getByLabel("Greeting", { exact: true });
  await greeting.fill("Hello Dice Goblins");
  const bar = dialog.locator(".dash-save-box");
  const nav = dialog.getByRole("navigation", { name: "Settings", exact: true });
  // Close (its ×): held back, with what was typed.
  await dialog.getByRole("button", { name: "Close settings", exact: true }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(dialog).toBeVisible();
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  // Another section: held back too.
  await nav.getByRole("link", { name: "Language", exact: true }).click();
  await expect(nav.getByRole("link", { name: "Server settings", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  // The browser's back: the same.
  await page.evaluate(() => history.back());
  await expect(dialog).toBeVisible();
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  // Reset: nothing unsaved any more, and Close closes at once.
  await dialog.getByRole("button", { name: "Reset", exact: true }).click();
  await dialog.getByRole("button", { name: "Close settings", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

test("a bot without ui renders its generated Settings page", async ({ page }) => {
  const dialog = await open(page, "", "Cozy Corner");
  // All owned bots other than mochi use the generated page in the mock.
  const buttons = dialog.locator("li button").filter({ hasText: "Your bot" }).filter({ hasNotText: "mochi" });
  await buttons.first().click();
  await expect(dialog.getByRole("heading", { name: "Settings", exact: true, level: 1 }).or(dialog.getByRole("heading", { name: "Settings", exact: true, level: 2 }))).toBeVisible();
  await expect(dialog.getByText("Loading…", { exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("Page", { exact: true })).toHaveCount(0);
});

test("a member without management cannot reach the member page from server settings", async ({ page }) => {
  const dialog = await open(page, "&mockPageViewer=member");
  await expect(dialog.getByRole("button", { name: /mochi/ })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /goblin-gm/ })).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "Leaderboard" })).toHaveCount(0);
});
