import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's bot page on a phone: it all fits at 375 px, with no sideways scroll. */

test.use({ viewport: { width: 375, height: 812 } });

const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const token = (appId: string) => `${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`;

test("phone: the header, problems and their details fit", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Build mochi in the chat" })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveText(["Activity", "Versions", "Dashboard", "Channels", "Share", "Settings", "Editors"]);
  await noSideScroll(page);
  await page.getByRole("button", { name: "1 problem" }).tap();
  await page.getByRole("button", { name: "Details" }).tap();
  await expect(page.getByText("TypeError: Cannot read properties of undefined (reading 'length')").first()).toBeVisible();
  await noSideScroll(page);
  for (const tab of ["Versions", "Channels", "Share", "Settings"]) {
    await page.getByRole("tab", { name: tab }).tap();
    await noSideScroll(page);
  }
});

test("phone: a new token from the notice, the button under the field", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await page.getByRole("button", { name: "Paste a new token" }).tap();
  const field = page.getByLabel("Bot token");
  // A password field here too, so the keyboard doesn't learn what's typed.
  await expect(field).toHaveAttribute("type", "password");
  const save = page.getByRole("button", { name: "Save" });
  // Too narrow for the button inside: it goes under the field.
  expect((await save.boundingBox())!.y).toBeGreaterThan((await field.boundingBox())!.y + 30);
  await noSideScroll(page);
  await field.fill(token("1300000000000000077"));
  await expect(page.getByText("New token saved. pebble is answering again.")).toBeVisible();
  await expect(page.getByText(/Discord stopped accepting/)).toHaveCount(0);
});

test("phone: every notice fits", async ({ page }) => {
  for (const [bot, text] of [["bot_nimbus", "isn't in Dice Goblins yet"], ["bot_juniper", "Its Discord app is turned off"], ["bot_quizzy", "is paused"]]) {
    await page.goto(`/bots/${bot}?mock=problems&fast`);
    await expect(page.getByText(new RegExp(text))).toBeVisible();
    await noSideScroll(page);
  }
});

test("phone: kit 2's record is the whole screen with the phone header; a refused Ban stacks its buttons and says why", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?page=moderation&mock=seeded&fast&mockPages=kit2");
  await expect(page.getByRole("heading", { name: "Moderation", level: 2 })).toBeVisible();
  await page.getByRole("tab", { name: "People" }).tap();
  await page.getByRole("tabpanel", { name: "People" }).getByRole("button", { name: "mika", exact: true }).tap();
  const record = page.getByRole("dialog", { name: "Member" });
  await expect(record).toBeVisible();
  // Its opening zoom done, it is the screen's whole width.
  await expect.poll(async () => (await record.boundingBox())?.width).toBe(375);
  await expect(record.getByRole("button", { name: "Close window" })).toBeVisible();
  await record.getByRole("button", { name: "Ban", exact: true }).tap();
  const ban = page.getByRole("alertdialog", { name: "Ban mika?" });
  await ban.getByRole("textbox", { name: "Reason" }).fill("Scam links");
  // The action on top, Go back under it.
  const act = (await ban.getByRole("button", { name: "Ban", exact: true }).boundingBox())!, cancel = (await ban.getByRole("button", { name: "Go back" }).boundingBox())!;
  expect(act.y).toBeLessThan(cancel.y);
  await ban.getByRole("button", { name: "Ban", exact: true }).tap();
  await expect(ban.getByRole("alert")).toContainText("Discord won't let the bot ban mika.");
  await noSideScroll(page);
  await ban.getByRole("button", { name: "Go back" }).tap();
  await record.getByRole("button", { name: "Close window" }).tap();
  await expect(record).toHaveCount(0);
  await noSideScroll(page);
});
