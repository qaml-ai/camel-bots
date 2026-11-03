import { expect, test, type Page } from "@playwright/test";

/**
 * The test channel's copied server (docs/test-server-copy.md), in mock mode: Rowan manages Cozy Corner and Dice Goblins
 * (camelBot is in both) and Study Hall (it isn't); mochi is in Dice Goblins alone, so its channel copies it, and penny
 * is in none, so hers is the made-up server.
 */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const more = async (page: Page, bot: string) => {
  await panel(page, bot).getByRole("button", { name: `More for #try-${bot}` }).click();
  return page.getByRole("menuitem").first();
};

test("the ⋯ menu names the server copied, and the picker copies another, adds camelBot to one, or goes back to the made-up server", async ({ page, context }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@penny ");
  await expect(await more(page, "penny")).toHaveText("Copy your serverTest with its real channels and roles.");
  await page.keyboard.press("Escape");

  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await expect(channel).toContainText("Its channels and roles come from Dice Goblins.");
  await expect(channel.getByRole("img", { name: "Only you see this. Its channels and roles come from Dice Goblins. Nothing goes to Discord." })).toBeVisible();
  const item = await more(page, "mochi");
  await expect(item).toHaveText("Test copy of Dice GoblinsYour real server isn't changed.");
  await item.click();
  const dialog = page.getByRole("dialog", { name: "Which server should this test channel copy?" });
  const servers = dialog.getByRole("list", { name: "Servers" });
  await expect(servers.getByRole("listitem").filter({ hasText: "Dice Goblins" })).toContainText("Copying");
  await expect(servers.getByRole("listitem").filter({ hasText: "Study Hall" })).toContainText("camelBot stays quiet there until you publish a bot.");

  // A ready one: copied, and the picker closes.
  await servers.getByRole("button", { name: "Cozy Corner" }).click();
  await expect(dialog).toBeHidden();
  await expect(channel).toContainText("Its channels and roles come from Cozy Corner.");

  // Study Hall: Discord's screen in a new tab; back here, it can be picked.
  await (await more(page, "mochi")).click();
  const popup = context.waitForEvent("page");
  await servers.getByRole("link", { name: "Add camelBot" }).click();
  const discord = await popup;
  await discord.getByRole("button", { name: "Authorize" }).click();
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await servers.getByRole("button", { name: "Study Hall" }).click();
  await expect(dialog).toBeHidden();
  await expect(channel).toContainText("Its channels and roles come from Study Hall.");

  // The made-up server again: nothing copied.
  await (await more(page, "mochi")).click();
  await servers.getByRole("button", { name: /^A made-up server/ }).click();
  await expect(dialog).toBeHidden();
  await expect(channel).not.toContainText("Its channels and roles come from");
  await expect(await more(page, "mochi")).toHaveText("Copy your serverTest with its real channels and roles.");
});

test("camel-builder's Another server link opens that bot's test channel with the picker, once", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&copyServer=bot_quizzy");
  const dialog = page.getByRole("dialog", { name: "Which server should this test channel copy?" });
  await expect(dialog).toBeVisible();
  await expect(panel(page, "quizzy")).toBeVisible();
  await expect(page).not.toHaveURL(/copyServer/);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("a copy that failed says so under the welcome and in the picker", async ({ page }) => {
  // mochi's pick is Study Hall, which camelBot isn't in.
  await page.goto("/?mock=seeded&fast&mockServerCopy=gone");
  await message(page).fill("@mochi ");
  const line = "camelBot isn't in Study Hall anymore, so this test used the made-up server.";
  await expect(panel(page, "mochi").getByRole("status")).toHaveText(line);
  await (await more(page, "mochi")).click();
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText(line);
});
