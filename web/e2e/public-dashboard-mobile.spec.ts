import { expect, test, type Page } from "@playwright/test";

/**
 * A bot's dashboard for the people in its servers, on a phone (About-Phone, Dash-Phone): the About page's question over
 * its grey button (for a signed-in member), the sign-in card, the row of page tabs ending with the bot's page, and Sign out in the viewer's sheet.
 */

const fitsTheWidth = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("About: the question over a grey full-width button, under Add to Discord, and no quiet line", async ({ page }) => {
  await page.goto("/b/demo?mock=seeded&fast");
  const open = page.getByRole("link", { name: "Open your dashboard" });
  // Only the button is there to find: the line's link is hidden on a phone.
  await expect(open).toHaveCount(1);
  await expect(page.getByText("In a server with mochi? Open your dashboard.", { exact: true })).toBeHidden();
  const ask = page.getByText("In a server with mochi?", { exact: true });
  await expect(ask).toBeVisible();
  const add = (await page.getByRole("link", { name: "Add to Discord" }).boundingBox())!;
  const question = (await ask.boundingBox())!;
  const button = (await open.boundingBox())!;
  expect(question.y).toBeGreaterThan(add.y + add.height);
  expect(button.y).toBeGreaterThan(question.y + question.height);
  expect(Math.round(button.width)).toBe(Math.round(add.width));
  expect(Math.round(button.height)).toBe(40);
  await open.click();
  await expect(page).toHaveURL(/\/b\/demo\/dashboard$/);
  await expect(page.getByRole("button", { name: "Leaderboard" })).toBeVisible();
  expect(await fitsTheWidth(page)).toBe(true);
});

test("About, signed out or in no server with it: no question and no button", async ({ page }) => {
  for (const address of ["/b/demo?fast", "/b/demo?mock=seeded&fast&mockPublicViewer=none"]) {
    await page.goto(address);
    await expect(page.getByRole("link", { name: "Add to Discord" })).toBeVisible();
    await expect(page.getByText("In a server with mochi?")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(0);
  }
});

test("A member on a phone: the tabs end with the bot's page, and the picture's sheet has Sign out and no Edit", async ({ page }) => {
  await page.goto("/b/demo/dashboard?mock=seeded&fast");
  const tabs = page.getByRole("navigation", { name: "Pages" });
  await expect(tabs.getByRole("button", { name: "Leaderboard" })).toHaveAttribute("aria-current", "page");
  await expect(tabs.getByRole("link", { name: "mochi's page" })).toBeVisible();
  expect(await fitsTheWidth(page)).toBe(true);
  await page.getByRole("button", { name: "Rowan", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "Rowan" });
  await expect(sheet.getByText("Member", { exact: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "Edit mochi" })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign in to see mochi's pages for your server.")).toBeVisible();
  await expect(page).toHaveURL(/\/b\/demo\/dashboard/);
});

test("In no server with it, on a phone: the card fits, with Back and a Sign out 44px to tap", async ({ page }) => {
  await page.goto("/b/demo/dashboard?mock=seeded&fast&mockPublicViewer=none");
  await expect(page.getByText("No pages for you here yet", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to mochi" })).toBeVisible();
  const signOut = page.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  expect(Math.round((await signOut.boundingBox())!.height)).toBe(44);
  expect(await fitsTheWidth(page)).toBe(true);
});
