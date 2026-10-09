import { expect, test, type Page } from "@playwright/test";

/** The chat's test panel and a new bot's first message, at the edges: Discord's /bot form, a kickoff from before a reload. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const asked = (page: Page) => page.getByRole("article", { name: "Rowan" }).filter({ hasText: "@penny Post the rules too" });
const open = async (page: Page) => {
  await page.goto("/?ui=discord&mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};
/** penny's first message, kept from before a reload and marked on its way `ago` ms before now. */
const onItsWay = (page: Page, ago: number) =>
  page.evaluate((before) => {
    window.sessionStorage.setItem("camel-bots:kickoff:bot_penny", "Post the rules too");
    window.sessionStorage.setItem("camel-bots:kickoff:bot_penny:sending", String(Date.now() - before));
  }, ago);

test("the test channel takes a command in Discord's /bot form, and Enter runs it at once", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await expect(channel).toBeVisible();
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  const replies = channel.getByRole("article", { name: "camel" });

  // Typed in full, as in Discord: one Enter runs it, as it was typed.
  await field.fill("/mochi roll");
  await field.press("Enter");
  await expect(field).toHaveValue("");
  await expect(replies).toHaveCount(1);
  await expect(channel).toContainText("used /mochi roll");
  // The short form still works.
  await field.fill("/roll");
  await field.press("Enter");
  await expect(replies).toHaveCount(2);

  // Half typed: Enter completes the name, in the form typed, and the next Enter runs it.
  await field.pressSequentially("/mochi ro");
  await field.press("Enter");
  await expect(field).toHaveValue("/mochi roll ");
  await field.press("Enter");
  await expect(field).toHaveValue("");
  await expect(replies).toHaveCount(3);
});

test("a first message on its way from before a reload is sent once its minute is up, if it never arrived", async ({ page }) => {
  await page.clock.install();
  await page.clock.resume();
  await open(page);
  await onItsWay(page, 1_000);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // Waited for, not sent again at once.
  await page.waitForTimeout(500);
  await expect(asked(page)).toHaveCount(0);
  // The minute is up, the person still here: it's taken as lost, and sent.
  await page.clock.fastForward("01:05");
  await expect(asked(page)).toHaveCount(1);
  expect(await page.evaluate(() => window.sessionStorage.getItem("camel-bots:kickoff:bot_penny"))).toBeNull();
});

test("a first message on its way from before a reload is forgotten as soon as it shows up in the chat", async ({ page }) => {
  await open(page);
  await onItsWay(page, 1_000);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // It arrives (here, typed: the same message).
  await message(page).fill("@penny Post the rules too");
  await message(page).press("Enter");
  await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem("camel-bots:kickoff:bot_penny"))).toBeNull();
  await expect(asked(page)).toHaveCount(1);
});
