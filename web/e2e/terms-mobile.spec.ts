import { expect, test, type Page } from "@playwright/test";

/** Agreeing to the Terms on a phone: the sign-in page's line, and the dialog, each fit the screen. */

test.use({ viewport: { width: 375, height: 812 } });

const dialog = (page: Page) => page.getByRole("alertdialog", { name: "Our Terms and Privacy Policy" });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
/** Inside the screen, with at least the 16px gutter each side. */
const fits = async (box: { x: number; width: number } | null) => {
  expect(box!.x).toBeGreaterThanOrEqual(16);
  expect(box!.x + box!.width).toBeLessThanOrEqual(375 - 16);
};

test("phone: the sign-in page's line fits under the button", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast");
  const line = page.getByText("By signing in, you agree to our Terms and Privacy Policy.");
  await expect(line).toBeVisible();
  await fits(await line.boundingBox());
  await noSideScroll(page);
});

test("phone: the dialog fits over the create flow, its buttons on screen; I agree takes it away", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await fits(await dialog(page).boundingBox());
  for (const name of ["Sign out", "I agree"]) {
    const button = (await dialog(page).getByRole("button", { name }).boundingBox())!;
    expect(button.y + button.height).toBeLessThanOrEqual(812);
  }
  await noSideScroll(page);
  await dialog(page).getByRole("button", { name: "I agree" }).tap();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeVisible();
});

test("phone: with what changed (an earlier agreement), the dialog still fits, its buttons on screen", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockTerms=again");
  await expect(dialog(page).getByText("We updated them on October 21.", { exact: false })).toBeVisible();
  await fits(await dialog(page).boundingBox());
  for (const name of ["Sign out", "I agree"]) {
    const button = (await dialog(page).getByRole("button", { name }).boundingBox())!;
    expect(button.y + button.height).toBeLessThanOrEqual(812);
  }
  await noSideScroll(page);
});
