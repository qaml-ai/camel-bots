import { expect, test, type Page } from "@playwright/test";

/** The front door on a phone (390x844): all of it on screen without scrolling, inside the 16px gutters. */

const HEADLINE = "Saw a bot made with camelAI? Make your own.";

async function fits(page: Page) {
  const { width, height } = page.viewportSize()!;
  for (const part of [page.getByRole("heading", { name: HEADLINE }), page.getByRole("button", { name: "Sign in with Discord" }), page.getByRole("link", { name: "camelAI Discord" })]) {
    const box = (await part.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    expect(box.x).toBeGreaterThanOrEqual(16);
    expect(box.x + box.width).toBeLessThanOrEqual(width - 16);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
}

test("phone: the front door fits the screen, with a sign-in notice too", async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await expect(page.getByRole("heading", { name: HEADLINE })).toBeVisible();
  await fits(page);
  await page.goto("/?mock=new&fast&signinError=signin_cancelled");
  await expect(page.getByRole("alert")).toBeVisible();
  await fits(page);
});
