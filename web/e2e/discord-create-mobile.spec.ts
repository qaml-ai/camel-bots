import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's create flow on a phone: a full-screen sheet, with Back and Continue docked at the bottom. */

test.use({ viewport: { width: 375, height: 812 } });

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const footer = (page: Page) => page.locator("main footer");
/** Nothing scrolls sideways: not the page, and not the flow's own scrolling column. */
const noSideScroll = async (page: Page) =>
  expect(
    await page.evaluate(() => {
      const column = document.querySelector("main footer")?.parentElement;
      return document.documentElement.scrollWidth <= window.innerWidth && (!column || column.scrollWidth <= column.clientWidth);
    }),
  ).toBe(true);
/** Back and Continue are docked at the bottom of the screen. */
async function docked(page: Page) {
  const bar = (await footer(page).boundingBox())!;
  expect(Math.round(bar.y + bar.height)).toBe(812);
  const continueBox = (await footer(page).getByRole("button").last().boundingBox())!;
  expect(continueBox.x + continueBox.width).toBeLessThanOrEqual(375 - 16 + 1);
}

test("phone: a full-screen sheet with Back and Continue docked on every step, and no sideways scroll", async ({ page }) => {
  await page.goto("/?ui=discord&mock=seeded&fast");
  await rail(page).getByRole("link", { name: "Make a new bot" }).tap();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await docked(page);
  await noSideScroll(page);

  await page.getByRole("button", { name: "Trivia night" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
  await docked(page);
  await noSideScroll(page);
  // The cards stack.
  const camel = (await page.getByRole("radio", { name: /^Camel's app/ }).locator("..").boundingBox())!;
  const own = (await page.getByRole("radio", { name: /^Your own app/ }).locator("..").boundingBox())!;
  expect(own.y).toBeGreaterThan(camel.y + camel.height - 1);

  await page.getByText("Your own app", { exact: true }).tap();
  await expect(page.getByRole("navigation", { name: "Steps" }).getByRole("button")).toHaveCount(4);
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
  await docked(page);
  await page.getByRole("button", { name: "Use Camel's app instead" }).tap();
  await expect(page.getByRole("navigation", { name: "Steps" }).getByRole("button")).toHaveCount(3);
  await page.getByRole("button", { name: "Continue" }).tap();

  await expect(page.getByRole("heading", { name: "Name your bot" })).toBeVisible();
  await docked(page);
  await noSideScroll(page);
  await page.getByRole("textbox", { name: "Name" }).fill("Trivia Bot For Game Night");
  await expect(page.getByText(/Use lowercase letters/)).toBeVisible();
  await noSideScroll(page);
  // The longest name there is still fits: the button cuts it short, and so does the command in the preview.
  await page.getByRole("textbox", { name: "Name" }).fill("a-very-long-trivia-bot-name-here");
  await expect(page.getByRole("button", { name: "Create a-very-long-trivia-bot-name-here" })).toBeEnabled();
  await docked(page);
  await noSideScroll(page);

  await page.getByRole("link", { name: "Close" }).tap();
  await expect(rail(page)).toBeVisible();
});

test("phone: a double tap on Continue goes one step, and never makes the bot", async ({ page }) => {
  await page.goto("/new?ui=discord&mock=seeded&fast");
  await page.getByRole("button", { name: "Trivia night" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
  await page.waitForTimeout(500);
  // Two quick taps where Continue is (and where Create will be).
  const next = (await page.getByRole("button", { name: "Continue" }).boundingBox())!;
  const x = next.x + next.width / 2;
  const y = next.y + next.height / 2;
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(120);
  await page.touchscreen.tap(x, y);
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("brainy");
  await page.waitForTimeout(600);
  await expect(page).toHaveURL(/step=name$/);
});

test("phone: a brand-new user goes from the flow to the bot", async ({ page }) => {
  await page.goto("/?ui=discord&mock=empty&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Welcome new members and show them the rules");
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("penny");
  await docked(page);
  await page.getByRole("button", { name: "Create penny" }).tap();
  await expect(page).toHaveURL(/\/bots\/bot_/);
  await expect(page.getByText("Welcome new members and show them the rules").first()).toBeVisible();
});
