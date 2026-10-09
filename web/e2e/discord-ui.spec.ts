import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's switch (src/lib/ui-flag.ts): `.discord` on <html>, dark only, remembered until turned off. */

const look = (page: Page) =>
  page.evaluate(() => ({
    classes: [...document.documentElement.classList].sort(),
    background: getComputedStyle(document.body).backgroundColor,
  }));
/** Home: the list of bots in the current UI, the chat with camel-builder in the Discord-style one. */
const home = async (page: Page, url: string, discord = false) => {
  await page.goto(url);
  await expect(discord ? page.getByRole("heading", { level: 1, name: "camel-builder" }) : page.getByRole("heading", { name: "Your bots" })).toBeVisible();
};
/** The account menu's items: the header's in the current UI, the rail's in the Discord-style one. */
const accountMenu = async (page: Page, button: string) => {
  await page.getByRole("button", { name: button }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  const items = await page.getByRole("menuitem").allTextContents();
  await page.keyboard.press("Escape");
  return items;
};

test("?ui=discord turns on Discord's look, dark only, until ?ui=classic", async ({ page }) => {
  // Someone who picked light mode in the current UI.
  await page.addInitScript(() => window.localStorage.setItem("camel-bots:theme", "light"));

  await home(page, "/?ui=discord&mock=seeded&fast", true);
  expect(await look(page)).toEqual({ classes: ["dark", "discord"], background: "rgb(0, 0, 0)" });
  expect(await accountMenu(page, "Rowan: your account")).toEqual(["Sign out"]);

  // Remembered without the switch in the address, and across the app.
  await home(page, "/?mock=seeded&fast", true);
  expect(await look(page)).toEqual({ classes: ["dark", "discord"], background: "rgb(0, 0, 0)" });
  await page.getByRole("link", { name: /mochi/ }).first().click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);

  // Off again: their light theme is back.
  await home(page, "/?ui=classic&mock=seeded&fast");
  expect(await look(page)).toEqual({ classes: [], background: "oklch(0.985 0 0)" });
  await home(page, "/?mock=seeded&fast");
  expect((await look(page)).classes).toEqual([]);
});

test("without the switch, the app is as it was", async ({ page }) => {
  await home(page, "/?mock=seeded&fast");
  expect(await look(page)).toEqual({ classes: ["dark"], background: "oklch(0.16 0.004 285.8)" });
  expect(await accountMenu(page, "Account: Rowan")).toEqual(["Light mode", "Sign out"]);
});

test("index.html applies the switch before the app's code runs, so the other look never flashes", async ({ page }) => {
  // Only the inline script in index.html runs.
  await page.route(/\/src\/main\.tsx$/, (route) => route.abort());
  const classes = async (url: string) => {
    await page.goto(url);
    return page.evaluate(() => [...document.documentElement.classList].sort());
  };
  expect(await classes("/?ui=discord")).toEqual(["dark", "discord"]);
  // Remembered (by the app, not running here), even over a light theme, until ?ui=classic.
  await page.evaluate(() => {
    window.localStorage.setItem("camel-bots:ui", "discord");
    window.localStorage.setItem("camel-bots:theme", "light");
  });
  expect(await classes("/")).toEqual(["dark", "discord"]);
  expect(await classes("/?ui=retro")).toEqual(["dark", "discord"]);
  expect(await classes("/?ui=classic")).toEqual([]);
});
