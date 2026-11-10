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
  // away, keeps the value for this server, and the row then offers the way back to the bot's default.
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await dialog.getByLabel("Greeting", { exact: true }).fill("Hello Dice Goblins");
  await dialog.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toHaveCount(0);
  await expect(dialog.getByLabel("Greeting", { exact: true })).toHaveValue("Hello Dice Goblins");
  await expect(dialog.getByRole("button", { name: "Reset Greeting", exact: true })).toBeVisible();
  // The page picker is the dashboard's own drop-down, with the open page's title on it.
  const picker = dialog.getByRole("combobox", { name: "Page", exact: true });
  await expect(picker).toHaveText("Leaderboard");
  await picker.click();
  await page.getByRole("option", { name: "Tickets", exact: true }).click();
  await expect(picker).toHaveText("Tickets");
  await expect(dialog.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
});

test("unsaved settings: the page picker asks before it drops them, and a page that was left holds nothing back", async ({ page }) => {
  const dialog = await open(page);
  await dialog.getByRole("button", { name: "goblin-gm", exact: true }).click();
  await dialog.getByRole("tab", { name: "Manage", exact: true }).click();
  await dialog.getByLabel("Greeting", { exact: true }).fill("Hello Dice Goblins");
  await expect(dialog.getByRole("button", { name: "Save changes", exact: true })).toBeVisible();
  const picker = dialog.getByRole("combobox", { name: "Page", exact: true });
  const asked: string[] = [];
  const pick = async (title: string, answer: "accept" | "dismiss") => {
    page.once("dialog", window => { asked.push(window.message()); void window[answer](); });
    await picker.click();
    await page.getByRole("option", { name: title, exact: true }).click();
  };
  // "Cancel": still on the page, with what was typed.
  await pick("Tickets", "dismiss");
  await expect(picker).toHaveText("Leaderboard");
  await expect(dialog.getByLabel("Greeting", { exact: true })).toHaveValue("Hello Dice Goblins");
  expect(asked).toEqual(["Discard unsaved settings?"]);
  // "OK": the other page.
  await pick("Tickets", "accept");
  await expect(picker).toHaveText("Tickets");
  await expect(dialog.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
  expect(asked).toHaveLength(2);
  // The Settings that were left took what they said with them: the way back asks nothing.
  page.on("dialog", window => { asked.push(window.message()); void window.dismiss(); });
  await dialog.getByRole("button", { name: "Bots in Dice Goblins", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "goblin-gm", exact: true })).toBeVisible();
  expect(asked).toHaveLength(2);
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
