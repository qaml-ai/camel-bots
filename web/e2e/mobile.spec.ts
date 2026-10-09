import { expect, test } from "@playwright/test";

const noSideScroll = async (page: import("@playwright/test").Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

test("mobile: describe, chat and try it as tabs, add to Discord", async ({ page }) => {
  await page.goto("/?ui=classic&mock=new&fast");
  await noSideScroll(page);
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await page.getByRole("button", { name: "👋 Welcome new members" }).click();
  await page.getByRole("button", { name: "Create bot" }).click();
  await expect(page.getByRole("tab", { name: "Chat" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
  await noSideScroll(page);

  await page.getByRole("tab", { name: "Try it" }).click();
  const input = page.getByRole("combobox", { name: /Message #try-/ });
  await input.fill("/welcome who:kit");
  await input.press("Enter");
  await expect(page.getByText(/Welcome, kit!/)).toBeVisible();
  await noSideScroll(page);

  await page.getByRole("button", { name: "Add" }).click();
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Dice Goblins/ }).click();
  await page.getByRole("combobox", { name: "Channel" }).click();
  await page.getByRole("option", { name: /tavern/ }).click();
  await page.getByRole("button", { name: /to #tavern/ }).click();
  await expect(page.getByRole("heading", { name: /is live in #tavern/ })).toBeVisible();
  await page.getByRole("button", { name: "Back to builder" }).click();
  // One segmented control on a phone: Chat · Try it · Dashboard.
  await expect(page.getByRole("tablist")).toHaveCount(1);
  await page.getByRole("tab", { name: "Dashboard" }).click();
  await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
  await noSideScroll(page);
});
