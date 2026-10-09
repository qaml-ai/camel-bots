import { expect, test, type Page } from "@playwright/test";

/**
 * Which UI (src/lib/ui-flag.ts): the Discord-style one by default (`.discord` on <html>, dark only), and the classic one
 * with ?ui=classic, remembered until ?ui=discord.
 */

const look = (page: Page) =>
  page.evaluate(() => ({
    classes: [...document.documentElement.classList].sort(),
    background: getComputedStyle(document.body).backgroundColor,
  }));
/** Home: the chat with camel-builder in the Discord-style UI, the list of bots in the classic one. */
const home = async (page: Page, url: string, discord = false) => {
  await page.goto(url);
  await expect(discord ? page.getByRole("heading", { level: 1, name: "camel-builder" }) : page.getByRole("heading", { name: "Your bots" })).toBeVisible();
};
/** The account menu's items: the rail's in the Discord-style UI, the header's in the classic one. */
const accountMenu = async (page: Page, button: string) => {
  await page.getByRole("button", { name: button }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  const items = await page.getByRole("menuitem").allTextContents();
  await page.keyboard.press("Escape");
  return items;
};

test("the Discord-style UI is the default, dark only; ?ui=classic picks the classic one until ?ui=discord", async ({ page }) => {
  // Someone who picked light mode in the classic UI.
  await page.addInitScript(() => window.localStorage.setItem("camel-bots:theme", "light"));

  await home(page, "/?mock=seeded&fast", true);
  expect(await look(page)).toEqual({ classes: ["dark", "discord"], background: "rgb(0, 0, 0)" });
  expect(await accountMenu(page, "Rowan: your account")).toEqual(["Sign out"]);
  await page.getByRole("link", { name: /mochi/ }).first().click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);

  // The classic UI, with their light theme, remembered without the switch in the address.
  await home(page, "/?ui=classic&mock=seeded&fast");
  expect(await look(page)).toEqual({ classes: [], background: "oklch(0.985 0 0)" });
  await home(page, "/?mock=seeded&fast");
  expect((await look(page)).classes).toEqual([]);

  // Back to the default, and that's remembered too.
  await home(page, "/?ui=discord&mock=seeded&fast", true);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);
  await home(page, "/?mock=seeded&fast", true);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);
});

test("the classic UI is as it was, with its theme toggle", async ({ page }) => {
  await home(page, "/?ui=classic&mock=seeded&fast");
  expect(await look(page)).toEqual({ classes: ["dark"], background: "oklch(0.16 0.004 285.8)" });
  expect(await accountMenu(page, "Account: Rowan")).toEqual(["Light mode", "Sign out"]);
  await page.getByRole("button", { name: "Account: Rowan" }).click();
  await page.getByRole("menuitem", { name: "Light mode" }).click();
  expect(await look(page)).toEqual({ classes: [], background: "oklch(0.985 0 0)" });
  expect(await accountMenu(page, "Account: Rowan")).toEqual(["Dark mode", "Sign out"]);
});

test("index.html applies the UI before the app's code runs, so the other look never flashes", async ({ page }) => {
  // Only the inline script in index.html runs.
  await page.route(/\/src\/main\.tsx$/, (route) => route.abort());
  const classes = async (url: string) => {
    await page.goto(url);
    return page.evaluate(() => [...document.documentElement.classList].sort());
  };
  expect(await classes("/")).toEqual(["dark", "discord"]);
  // Even over a light theme picked in the classic UI.
  await page.evaluate(() => window.localStorage.setItem("camel-bots:theme", "light"));
  expect(await classes("/")).toEqual(["dark", "discord"]);
  expect(await classes("/?ui=classic")).toEqual([]);
  // The classic UI, remembered (by the app, not running here), until ?ui=discord.
  await page.evaluate(() => window.localStorage.setItem("camel-bots:ui", "classic"));
  expect(await classes("/")).toEqual([]);
  expect(await classes("/?ui=retro")).toEqual([]);
  expect(await classes("/?ui=discord")).toEqual(["dark", "discord"]);
  // An older remembered ?ui=discord is the default too.
  await page.evaluate(() => window.localStorage.setItem("camel-bots:ui", "discord"));
  expect(await classes("/")).toEqual(["dark", "discord"]);
});
