import { expect, test } from "@playwright/test";

/** The owner's Page tab on the bot page (docs/design/pages.md §4), against the mock's two example pages. */

const open = async (page: import("@playwright/test").Page, bot = "bot_mochi", extra = "") => {
  await page.goto(`/bots/${bot}?mock=seeded&fast${extra}`);
  await page.getByRole("tab", { name: "Page", exact: true }).click();
  return page.getByRole("region", { name: "Page", exact: true });
};

test("the leaderboard: stats, table and chart; bot text is text; Manage has the button and the settings", { tag: "@smoke" }, async ({ page }) => {
  const region = await open(page);
  await expect(region.getByRole("heading", { name: "Leaderboard" })).toBeVisible();
  await expect(region.getByText("Players", { exact: true })).toBeVisible();
  await expect(region.getByRole("cell", { name: "@mika" })).toBeVisible();
  // A name that looks like HTML shows as written, and creates no element.
  await expect(region.getByRole("cell", { name: "@<b>sneaky</b>" })).toBeVisible();
  expect(await region.locator("td b").count()).toBe(0);
  await expect(region.getByRole("img", { name: "Points per day" })).toBeVisible();
  await expect(region.getByRole("tab", { name: "Manage" })).toBeVisible();
  await region.getByRole("tab", { name: "Manage" }).click();
  await expect(region.getByRole("button", { name: "Reset this week" })).toBeVisible();
  await expect(region.getByLabel("Greeting", { exact: true })).toBeVisible(); // <Settings/>: the shipped settings form
  await page.screenshot({ path: "/tmp/page-tab-leaderboard.png", fullPage: true });
});

test("a danger button confirms first, then calls the method and the table refetches", async ({ page }) => {
  const region = await open(page);
  await expect(region.getByRole("cell", { name: "@mika" })).toBeVisible();
  await region.getByRole("tab", { name: "Manage" }).click();
  await region.getByRole("button", { name: "Reset this week" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Clear every score in this server?");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await region.getByRole("tab", { name: "This week" }).click();
  await expect(region.getByRole("cell", { name: "@mika" })).toBeVisible(); // cancelled: nothing changed
  await region.getByRole("tab", { name: "Manage" }).click();
  await region.getByRole("button", { name: "Reset this week" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Reset this week" }).click();
  await region.getByRole("tab", { name: "This week" }).click();
  await expect(region.getByText("No points yet")).toBeVisible();
});

test("the tickets page: a form with a confirm, and the list refetches without the closed ticket", async ({ page }) => {
  const region = await open(page);
  await region.getByLabel("Page", { exact: true }).selectOption({ label: "Tickets" });
  await expect(region.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
  await expect(region.getByText("Ban appeal")).toBeVisible();
  await expect(region.getByText("Role <i>missing</i> after verifying")).toBeVisible();
  const before = await region.getByRole("button", { name: "Close", exact: true }).count();
  expect(before).toBe(3);
  await region.getByLabel("Reason").first().fill("Sorted out");
  await region.getByRole("button", { name: "Close", exact: true }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Close", exact: true }).click();
  await expect(region.getByRole("button", { name: "Close", exact: true })).toHaveCount(2);
  await expect(region.getByText("Can't see the #rules channel")).toHaveCount(0);
});

test("preview shows the draft's data on the test server, and says what the builder should fix", async ({ page }) => {
  const region = await open(page);
  await region.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(region.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await expect(region.getByRole("cell", { name: "@mika" })).toHaveCount(0);
  await expect(region.getByLabel("Server", { exact: true })).toBeDisabled();
  await expect(region.getByRole("complementary", { name: "Notes for the builder" })).toContainText('"rank" isn\'t a field');
  await region.getByRole("button", { name: "Live", exact: true }).click();
  await expect(region.getByRole("cell", { name: "@mika" })).toBeVisible();
});

test("a failing data shows an inline error to retry, with what the bot said for its owner", async ({ page }) => {
  const region = await open(page, "bot_mochi", "&pagesFail=top");
  const alert = region.getByRole("alert");
  await expect(alert).toContainText("Couldn't load this. Try again");
  await expect(alert).toContainText("Cannot read properties of undefined");
  await expect(alert).toContainText("Run run_mock_7f3a");
  // The rest of the page still loaded: the stats and the chart did not wait for the table.
  await expect(region.getByText("Players", { exact: true })).toBeVisible();
  await expect(alert.getByRole("button", { name: "Retry" })).toBeVisible();
  await alert.getByRole("button", { name: "Open in Activity" }).click();
  await expect(page.getByRole("tab", { name: "Activity", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("a bot without a page shows its settings; a server picker follows the bot's servers", async ({ page }) => {
  const region = await open(page, "bot_quizzy");
  await expect(region.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(region.getByLabel("Page", { exact: true })).toHaveCount(0);
  const server = region.getByLabel("Server", { exact: true });
  await expect(server).toBeEnabled();
});

test("dark mode and keyboard: the controls reach focus and take Enter", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const region = await open(page);
  await region.getByRole("tab", { name: "Manage" }).focus();
  await page.keyboard.press("Enter");
  const reset = region.getByRole("button", { name: "Reset this week" });
  await reset.focus();
  await expect(reset).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});
