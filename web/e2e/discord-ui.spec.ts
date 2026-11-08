import { expect, test, type Page } from "@playwright/test";

/** The UI (docs/discord-ui.md): `.discord` on <html>, dark only, from the first paint. */

const look = (page: Page) =>
  page.evaluate(() => ({
    classes: [...document.documentElement.classList].sort(),
    background: getComputedStyle(document.body).backgroundColor,
  }));

test("dark only, with Discord's colours, even over a choice from the old UI", async ({ page }) => {
  // Someone who picked the old UI, in light mode.
  await page.addInitScript(() => {
    window.localStorage.setItem("camel-bots:theme", "light");
    window.localStorage.setItem("camel-bots:ui", "classic");
  });

  for (const url of ["/?mock=seeded&fast", "/?ui=classic&mock=seeded&fast"]) {
    await page.goto(url);
    await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
    expect(await look(page)).toEqual({ classes: ["dark", "discord"], background: "rgb(0, 0, 0)" });
  }
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  // Moving account controls to Settings must not bring back a theme or UI choice.
  await expect(page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link")).toHaveText([
    "My account", "Server settings", "Notifications", "Language", /^Get help in our Discord/, "Privacy", "Terms",
  ]);
  await expect(page.getByRole("switch")).toHaveCount(0);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);
  await page.getByRole("button", { name: "Close settings" }).click();
  await page.getByRole("link", { name: /mochi/ }).first().click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  expect((await look(page)).classes).toEqual(["dark", "discord"]);
});

test("index.html has the look before the app's code runs, so no other look flashes", async ({ page }) => {
  await page.route(/\/src\/main\.tsx$/, (route) => route.abort());
  await page.goto("/?ui=classic");
  expect((await look(page)).classes).toEqual(["dark", "discord"]);
});
