import { expect, test, type Page } from "@playwright/test";
import { chooseServer } from "./mock-discord";

/**
 * The app's own cards in the chat (lib/release-cards.ts), not camel-builder's: Publish vN after a save that leaves the
 * draft ahead of what's live, then Add to Discord while a published bot is in no channel.
 */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const ask = async (page: Page, text: string, done: string | RegExp) => {
  await box(page).fill(text);
  await box(page).press("Enter");
  await expect(page.getByText(done)).toBeVisible({ timeout: 15_000 });
};
const open = async (page: Page) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};

test("a save offers Publish vN with what changed; publishing a bot in no channel offers Add to Discord, which goes once it's in", { tag: "@smoke" }, async ({ page, context }) => {
  await open(page);
  // penny was saved but never published: its card is there already, with no version number (a "version 2" of a bot
  // nobody has seen live puzzles).
  const publish = page.getByRole("region", { name: "Publish @penny" }).getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toHaveCount(1);
  await expect(page.getByText(/^Publish @penny\?$/)).toBeVisible();
  const first = page.getByRole("region", { name: "Publish @penny" });
  await expect(first.getByText("It isn't live yet. People will be able to use /penny welcome once you publish it and add it to a server.")).toBeVisible();

  // A newer save replaces it: still one card, now after the newest save, saying what it changes in plain words; its
  // files are behind Details.
  await ask(page, "@penny add a rules command", /Done: @penny has/);
  await expect(publish).toHaveCount(1);
  await expect(first.getByText("It isn't live yet. People will be able to use /penny welcome and /penny rules once you publish it and add it to a server.")).toBeVisible();
  await expect(first.getByText("bot.ts added")).toHaveCount(0);
  await first.getByRole("button", { name: "Details" }).click();
  await expect(first.getByText("bot.ts added")).toBeVisible();

  // The click is the approval: published, and, in no channel yet, it offers Add to a channel.
  await publish.click();
  await expect(publish).toHaveCount(0);
  const offer = page.getByText("@penny is published. Add it to a channel?");
  await expect(offer).toBeVisible();

  // Discord's own screen, in a new tab; the chat sees the bot arrive and the card goes.
  const card = page.getByRole("region", { name: "Add @penny to Discord" });
  const [discord] = await Promise.all([context.waitForEvent("page"), card.getByRole("button", { name: "Add to a channel" }).click()]);
  await expect(discord).toHaveURL(/\/mock-discord\/install\?bot=bot_penny/);
  await chooseServer(discord, "Dice Goblins");
  await discord.getByRole("button", { name: "Authorize" }).click();
  await expect(page.getByText("Waiting for Discord…")).toBeVisible();
  // That tab comes back to penny's page, which picks the channel.
  await discord.getByRole("dialog", { name: "Where should penny work?" }).getByRole("button", { name: "Add penny to #tavern" }).click();
  await expect(offer).toHaveCount(0, { timeout: 10_000 });
});

test("publishing a bot that chats in DMs, in no channel: Add to a channel says it can be talked to there meanwhile", async ({ page }) => {
  await page.goto("/?mock=dm-chat&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await ask(page, "@penny add a rules command", /Done: @penny has/);
  await page.getByRole("button", { name: /^Publish v\d+$/ }).click();
  const card = page.getByRole("region", { name: "Add @penny to Discord" });
  await expect(card).toContainText("@penny is published. Add it to a channel?");
  await expect(card).toContainText("You can talk to it in your Discord DMs with camelBot. In a server, it only answers in the channels it's added to.");
  await expect(card).not.toContainText("A bot only answers");
});

test("Not now closes a card: Publish until the next save, Add to Discord for good", async ({ page }) => {
  await open(page);
  const card = page.getByRole("region", { name: "Publish @penny" });
  await card.getByRole("button", { name: "Not now" }).click();
  await expect(card).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await expect(card).toHaveCount(0);

  await ask(page, "@penny add a rules command", /Done: @penny has/);
  await card.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByText("@penny is published. Add it to a channel?")).toBeVisible();
  await page.getByRole("region", { name: "Add @penny to Discord" }).getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText("@penny is published. Add it to a channel?")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await expect(page.getByText("@penny is published. Add it to a channel?")).toHaveCount(0);
});

test("a bot already in Discord: Publish vN, and nothing after", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi add a help command", /Done: @mochi has/);
  const card = page.getByRole("region", { name: "Publish @mochi" });
  await expect(page.getByText(/^Publish @mochi as version \d+\?$/)).toBeVisible();
  await expect(card.getByText("Version 2 is live right now. Version 3 adds /mochi help.")).toBeVisible();
  await card.getByRole("button", { name: /^Publish v\d+$/ }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("@mochi is published. Add it to a channel?")).toHaveCount(0);
});

test("the bar above the message box: changes not live with Publish until published, then Add to a channel while in none", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi add a help command", /Done: @mochi has/);
  const bar = page.getByRole("status", { name: "@mochi in Discord" });
  await expect(bar).toContainText(/@mochi has (a change|\d+ changes) not live yet: Discord still runs version 2\./);
  // Not now on the card leaves the bar: it stays until it's live.
  await page.getByRole("region", { name: "Publish @mochi" }).getByRole("button", { name: "Not now" }).click();
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "Publish" }).click();
  await expect(bar).toHaveCount(0);
});
