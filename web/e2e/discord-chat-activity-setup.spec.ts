import { expect, test, type Page } from "@playwright/test";

/**
 * camel-builder's card for putting a bot's dashboard inside Discord (request_activity_setup): the Dashboard tab's own
 * setup window opens over the chat, and stays open when camel-builder hears it's ready. Mock mode's camel-builder asks
 * on "set up … inside Discord" (src/api/mock/user-builder.ts) and is answered as the server would be, once the window's
 * checks find the setup ready.
 */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const card = (page: Page) => page.getByRole("article", { name: "camel-builder" }).last();
const status = (page: Page) => page.locator("[data-chat-status]");
const ask = async (page: Page, query: string, text: string) => {
  await page.goto(`/?mock=activity&fast${query}`);
  await expect(box(page)).toBeVisible();
  await box(page).fill(text);
  await box(page).press("Enter");
};
const marked = (page: Page) => page.addInitScript(() => localStorage.setItem("camelbots.inDiscord.mapping.1300000000000000099", "1"));

test("the card opens the setup window over the chat, which stays open as camel-builder hears it's ready", { tag: "@smoke" }, async ({ page }) => {
  await marked(page);
  await ask(page, "&mockActivity=on", "@juniper set up its dashboard inside Discord");
  await expect(card(page)).toContainText("Put @juniper's dashboard inside Discord");
  await expect(card(page)).toContainText("2 of 4 done. Next, add the Client Secret.");
  await expect(status(page)).toHaveAttribute("data-chat-status", "input_required");
  await card(page).getByRole("button", { name: "Continue", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "Put juniper's dashboard inside Discord" });
  await expect(dialog.getByText("Step 3 of 4")).toBeVisible();
  const field = dialog.getByLabel("Juniper's Client Secret", { exact: true });
  await field.fill("accepted-example-value");
  await field.press("Enter");
  await expect(dialog.getByText("Juniper's Client Secret is saved. Discord accepted it.")).toBeVisible();
  // Ready: camel-builder goes on behind the window, which stays where it was.
  await expect(page.getByText("Done: @juniper's dashboard can open inside Discord now.")).toBeAttached();
  await expect(status(page)).toHaveAttribute("data-chat-status", "ready");
  await expect(dialog.getByText("Step 3 of 4")).toBeVisible();
  await dialog.getByRole("button", { name: "Next" }).click();
  await expect(dialog.getByText("Step 4 of 4")).toBeVisible();
  await dialog.getByRole("button", { name: "Finish later" }).click();
  await expect(dialog).toHaveCount(0);

  // Over: where it stands, and the way back in.
  await expect(card(page)).toContainText("3 of 4 done. Continue setup");
  await expect(card(page).getByRole("button", { name: "Not now" })).toHaveCount(0);
  await card(page).getByRole("button", { name: "Continue setup" }).click();
  await expect(dialog.getByText("Step 4 of 4")).toBeVisible();
});

test("closing the window before it's ready says not now, and the card stays a way back in", async ({ page }) => {
  await ask(page, "&mockActivity=todo", "@juniper set up its dashboard inside Discord");
  await expect(card(page)).toContainText("4 steps in Discord's Developer Portal, its site for bot makers. About 5 minutes. @juniper stays online.");
  await card(page).getByRole("button", { name: "Set it up" }).click();
  const dialog = page.getByRole("dialog", { name: "Put juniper's dashboard inside Discord" });
  await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("OK, it can wait.")).toBeVisible();
  await expect(card(page)).toContainText("Not set up yet. Set it up");
  await card(page).getByRole("button", { name: "Set it up" }).click();
  await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
  // Closing it now asks nothing: the call is over.
  await dialog.getByRole("button", { name: "Close" }).first().click();
  await expect(dialog).toHaveCount(0);
  await expect(status(page)).toHaveAttribute("data-chat-status", "ready");

  // Not now, the same.
  await box(page).fill("@juniper set up its dashboard inside Discord");
  await box(page).press("Enter");
  await card(page).getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText("OK, it can wait.")).toHaveCount(2);
  await expect(card(page)).toContainText("Not set up yet. Set it up");
});

test("on camelBot there's nothing to set up, and a finished setup is one line", async ({ page }) => {
  await ask(page, "", "@mochi set up its dashboard inside Discord");
  // On camelBot, how members open it comes before the link, so the link ends what's said.
  await expect(card(page)).toContainText("@mochi's dashboard opens inside Discord. Nothing to set up. Members press the App Launcher next to the message box, pick camelBot, then Launch. Try it in Discord");
  await expect(card(page).getByRole("link", { name: "Try it in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000002/920000000000000002");

  await ask(page, "&mockActivity=done", "@juniper set up its dashboard inside Discord");
  await expect(page.getByText("@juniper's dashboard already opens inside Discord, as Juniper.")).toBeVisible();
  await expect(card(page)).toContainText("@juniper's dashboard opens inside Discord. Try it in Discord");
  await expect(card(page).getByRole("link", { name: "Try it in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000001/910000000000000003");
  await expect(card(page).getByRole("button", { name: /Set it up|Continue|Not now/ })).toHaveCount(0);
});
