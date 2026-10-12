import { expect, test } from "@playwright/test";

/**
 * A bot's AI budget on its page: its use today against its daily budget, the control that raises it (up to the cap),
 * all the owner's bots against their ceiling, and the notice once a reply failed for it. Nothing for a bot without AI.
 */

test("a bot that uses AI: its use today, all your bots, and Raise limit up to the cap", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  const tile = page.getByTestId("ai-budget");
  await expect(tile).toContainText(/AI use today: \$0\.18 of \$1 \(resets in \d+ (h|min)\)/);
  await expect(tile).toContainText("All your bots today: $0.18 of $20");
  await tile.getByRole("button", { name: "Raise limit" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["$2 a day", "$3 a day", "$5 a day"]);
  await page.getByRole("menuitem", { name: "$5 a day" }).click();
  await expect(page.getByText("AI budget is now $5 a day")).toBeVisible();
  await expect(tile).toContainText(/of \$5 \(resets in/);
  await expect(tile).toContainText("That's the most a bot can have ($5 a day).");
});

test("a bot without AI shows nothing about it", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "mochi", level: 2 })).toBeVisible();
  await expect(page.getByTestId("ai-budget")).toHaveCount(0);
  await expect(page.getByText(/AI use today/)).toHaveCount(0);
});

test("a reply failed for today's budget: the notice says so, and raising it makes the notice go", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=ai-budget&fast");
  const notice = page.locator("main").getByText("mochi's AI replies are failing: it used today's $1 AI budget. Raise its budget to keep it going today.");
  await expect(notice).toBeVisible();
  await page.locator("main").getByRole("button", { name: "Raise limit" }).first().click();
  await page.getByRole("menuitem", { name: "$2 a day" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByTestId("ai-budget")).toContainText(/AI use today: \$1 of \$2/);
});
