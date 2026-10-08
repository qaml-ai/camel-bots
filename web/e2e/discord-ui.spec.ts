import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's switch (src/lib/ui-flag.ts): `.discord` on <html>, dark only, remembered until turned off. */

const look = (page: Page) =>
  page.evaluate(() => ({
    classes: [...document.documentElement.classList].sort(),
    background: getComputedStyle(document.body).backgroundColor,
  }));
const home = async (page: Page, url: string) => {
  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Your bots" })).toBeVisible();
};
const accountMenu = async (page: Page) => {
  await page.getByRole("button", { name: "Account: Rowan" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  const items = await page.getByRole("menuitem").allTextContents();
  await page.keyboard.press("Escape");
  return items;
};

test("?ui=discord turns on Discord's look, dark only, until ?ui=classic", async ({ page }) => {
  // Someone who picked light mode in the current UI.
  await page.addInitScript(() => window.localStorage.setItem("camel-bots:theme", "light"));

  await home(page, "/?ui=discord&mock=seeded&fast");
  expect(await look(page)).toEqual({ classes: ["dark", "discord"], background: "rgb(0, 0, 0)" });
  expect(await accountMenu(page)).toEqual(["Sign out"]);

  // Remembered without the switch in the address, and across the app.
  await home(page, "/?mock=seeded&fast");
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
  expect(await accountMenu(page)).toEqual(["Light mode", "Sign out"]);
});
