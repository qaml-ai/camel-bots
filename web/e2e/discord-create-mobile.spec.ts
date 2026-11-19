import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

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
  await page.goto("/?mock=seeded&fast");
  await rail(page).getByRole("link", { name: "Make a new bot" }).tap();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await docked(page);
  await noSideScroll(page);

  await page.getByRole("button", { name: "Trivia night" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Choose your bot's Discord app" })).toBeVisible();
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
  await page.getByRole("textbox", { name: "Name" }).fill("Trivia Bot For Game Night!");
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("trivia-bot-for-game-night!");
  await expect(page.getByText(/Use letters, numbers/)).toBeVisible();
  await noSideScroll(page);
  // The longest name there is still fits: the button cuts it short, and so does the command in the preview.
  await page.getByRole("textbox", { name: "Name" }).fill("a-very-long-trivia-bot-name-here");
  await expect(page.getByRole("button", { name: "Create a-very-long-trivia-bot-name-here" })).toBeEnabled();
  await docked(page);
  await noSideScroll(page);

  await page.getByRole("link", { name: "Close" }).tap();
  await expect(rail(page)).toBeVisible();
});

test("phone: the ideas wrap as whole chips, each on one line", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-10-21T12:00:00Z"));
  await page.goto("/new?mock=seeded&fast");
  const ideas = page.getByRole("group", { name: "Or start from an idea:" }).getByRole("button");
  // The voice chat bot keeps its New badge; it is sixth now, so no chip's name is assumed for the first one.
  await expect(ideas.filter({ hasText: "Voice chat bot" })).toHaveAccessibleName(/Voice chat bot/);
  await page.evaluate(() => document.fonts.ready);
  // Every chip is one line (about as tall as the others: a second line would add some 20px), inside the 16px gutters.
  const chips = await ideas.evaluateAll((buttons) => buttons.map((chip) => chip.getBoundingClientRect().toJSON() as DOMRect));
  expect(chips).toHaveLength(9);
  for (const chip of chips) {
    expect(Math.abs(chip.height - chips[1].height)).toBeLessThan(4);
    expect(chip.left).toBeGreaterThanOrEqual(16 - 1);
    expect(chip.right).toBeLessThanOrEqual(375 - 16 + 1);
  }
  await noSideScroll(page);
});

/**
 * Two quick taps where Continue is, made 120 ms apart: each carries the time it was made, which the page gets as the
 * click's timeStamp. The second reaches the page only once the next step (`heading`) is up and settled, as on a phone
 * too busy to get to it sooner. Returns once the page has handled it.
 */
async function doubleTap(page: Page, heading: string) {
  const next = footer(page).getByRole("button", { name: "Continue" });
  await expect(next).toBeEnabled();
  const box = (await next.boundingBox())!;
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const [origin, now] = await page.evaluate(() => [performance.timeOrigin, performance.now()]);
  const cdp = await page.context().newCDPSession(page);
  const tap = async (at: number) => {
    // In seconds since 1970.
    const timestamp = (origin + at) / 1000;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point], timestamp });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [], timestamp });
  };
  await tap(now);
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expect(footer(page).getByRole("button").last()).toBeEnabled();
  await page.evaluate(() => Object.assign(window, { tapped: new Promise((resolve) => window.addEventListener("click", resolve, { once: true, capture: true })).then(() => {}) }));
  await tap(now + 120);
  await page.evaluate(() => (window as unknown as { tapped: Promise<void> }).tapped);
  await cdp.detach();
}

test("phone: a double tap on Continue goes one step, and never makes the bot", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  // The bots the mock server is asked to make.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const createBot = api.createBot.bind(api);
    const made: unknown[] = [];
    Object.assign(window, { made });
    api.createBot = (input) => {
      made.push(input);
      return createBot(input);
    };
  });
  const url = () => page.evaluate(() => location.pathname + location.search);
  await page.getByRole("button", { name: "Trivia night" }).tap();
  await doubleTap(page, "Choose your bot's Discord app");
  expect(await url()).toBe("/new?step=app");
  // The second tap lands on Create (which also ignores a tap counted as a double tap's second).
  await doubleTap(page, "Name your bot");
  expect(await url()).toBe("/new?step=name");
  expect(await page.evaluate(() => (window as unknown as { made: unknown[] }).made)).toEqual([]);
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("brainy");
});

test("phone: the cards precede the preview and each comparison option has a label", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("button", { name: "Trivia night" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  const cards = (await page.getByRole("radiogroup", { name: "Your bot's Discord app" }).boundingBox())!;
  const compare = (await page.getByRole("button", { name: "See every difference" }).boundingBox())!;
  const tabs = (await page.getByRole("tablist", { name: "What changes" }).boundingBox())!;
  expect(compare.y).toBeGreaterThan(cards.y + cards.height);
  expect(tabs.y).toBeGreaterThan(compare.y + compare.height);
  await expect(page.getByRole("img", { name: /, with / })).toHaveCount(1);
  await page.getByRole("tab", { name: "DMs" }).tap();
  await expect(page.getByRole("img", { name: "DMs, with Camel's app" })).toContainText("camelBot shows its name on top");
  await docked(page);
  await noSideScroll(page);

  await page.getByRole("button", { name: "See every difference" }).tap();
  const dialog = page.getByRole("dialog", { name: "Camel's app or your own?" });
  await expect(dialog.locator("[data-slot=compare-head]")).toBeHidden();
  const row = dialog.getByRole("region", { name: "Getting started" }).getByRole("group", { name: "Setting it up" });
  await expect(row.getByText("Camel's app", { exact: true })).toBeVisible();
  await expect(row.getByText("Your own app", { exact: true })).toBeVisible();
  const box = (await dialog.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(375);
  await noSideScroll(page);
  await dialog.getByRole("button", { name: "More differences (7)" }).tap();
  await dialog.getByRole("button", { name: "Use your own app" }).tap();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("navigation", { name: "Steps" }).getByRole("button")).toHaveCount(4);
});

test("phone: the longest name still fits step 2's cards, preview and comparison", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("button", { name: "Trivia night" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("textbox", { name: "Name" }).fill("a-very-long-trivia-bot-name-here");
  await page.getByRole("button", { name: "Back", exact: true }).tap();
  await expect(page.getByText("Commands look like /a-very-long-trivia-bot-name-here trivia")).toBeVisible();
  await noSideScroll(page);
  // On Camel's app the replies and its profile carry its name too.
  for (const tab of ["Chatting", "Profile", "DMs"]) {
    await page.getByRole("tab", { name: tab }).tap();
    await noSideScroll(page);
  }
  await page.getByRole("button", { name: "See every difference" }).tap();
  await page.getByRole("dialog").getByRole("button", { name: "More differences (7)" }).tap();
  const dialog = page.getByRole("dialog");
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await dialog.locator(".overflow-y-auto").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await noSideScroll(page);
});

test("phone: connecting your own app and naming it fit, with Back and Continue docked", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new?mock=free-app&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("radiogroup", { name: "Your bot's Discord app" }).getByText("Your own app", { exact: true }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
  await docked(page);
  await noSideScroll(page);
  await page.getByLabel("Bot token").fill(`${Buffer.from("1300000000000000042").toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`);
  await expect(page.locator("[data-slot=found-app]")).toBeVisible();
  await docked(page);
  await noSideScroll(page);
  await page.getByRole("button", { name: "Continue" }).tap();
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toBeVisible();
  await name.fill("A Very Long Name For My Trivia B");
  await docked(page);
  await noSideScroll(page);
  await expect(page.getByRole("button", { name: "Create A Very Long Name For My Trivia B" })).toBeEnabled();
});

test("phone: a brand-new user goes from the flow to the bot", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=empty&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Welcome new members and show them the rules");
  await page.getByRole("button", { name: "Continue" }).tap();
  await page.getByRole("button", { name: "Continue" }).tap();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("penny");
  await docked(page);
  await page.getByRole("button", { name: "Create penny" }).tap();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("article", { name: "Rowan" })).toContainText("@penny Welcome new members and show them the rules");
  await expect(page.getByRole("button", { name: "Try penny in its test channel" })).toBeVisible();
});
