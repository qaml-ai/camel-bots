import { expect, test, type Page } from "@playwright/test";

/**
 * The bot page's notices for an own-app bot that misses messages while its slash commands work (`ReachNotice`): a
 * channel its app's role can't see, one its owner wrote in that it isn't added to, and Message Content off.
 */

const notice = (page: Page, text: string | RegExp) => page.locator("main").getByText(text);

test("a channel its app's role can't see: what to allow, and where", async ({ page }) => {
  await page.goto("/bots/bot_nimbus?mock=reach&fast");
  await expect(
    notice(
      page,
      "Nimbus's role can't see #tavern, so nimbus hears nothing there (its slash commands still work). In Discord, open #tavern's settings, then Permissions, and allow View Channel, Send Messages and Read Message History for Nimbus.",
    ),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
});

test("a channel its owner wrote in that it isn't added to: Add it there, and the notice goes", async ({ page }) => {
  await page.goto("/bots/bot_nimbus?mock=unheard&fast");
  await expect(notice(page, "You wrote in #off-topic, but nimbus isn't added there, so it only hears messages there that mention it.")).toBeVisible();
  await page.getByRole("button", { name: "Add to #off-topic" }).click();
  await expect(page.getByText("nimbus hears that channel now")).toBeVisible();
  // Then Message Content, off for its app, is next: nimbus reads messages.
  await expect(notice(page, /You wrote in #off-topic/)).toHaveCount(0);
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("off-topic");
});

test("Message Content off, for a bot that reads messages: Turn it on", async ({ page }) => {
  await page.goto("/bots/bot_nimbus?mock=unheard&fast");
  await page.getByRole("button", { name: "Add to #off-topic" }).click();
  const off = notice(page, "Nimbus can only read messages that mention it, reply to it, or are DMs. Discord's Message Content setting lets it read every message in its channels.");
  await expect(off).toBeVisible();
  await page.locator("main").getByRole("button", { name: "Turn it on" }).first().click();
  await expect(off).toHaveCount(0);
});
