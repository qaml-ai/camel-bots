import { expect, test, type Page } from "@playwright/test";

const title = "Updated camelBot plans";
const dialog = (page: Page) => page.getByRole("dialog", { name: title });
const told = (page: Page) => page.evaluate(() => JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}").announcement?.actions ?? []);

const open = async (page: Page, extra = "") => {
  await page.clock.install({ time: "2026-12-02T12:00:00Z" });
  await page.clock.resume();
  await page.goto(`/?mock=seeded&fast&mockAnnouncement=plans${extra}`);
  await expect(dialog(page)).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => told(page)).toEqual(["shown"]);
};

test("plans window shows once, Got it dismisses it, and reload does not reopen it", async ({ page }) => {
  await open(page);
  await expect(dialog(page).getByText("Your existing bots keep running")).toBeVisible();
  await dialog(page).getByRole("button", { name: "Got it", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await page.clock.runFor(1200);
  await expect(dialog(page)).toHaveCount(0);
  expect(await told(page)).toEqual(["shown", "dismissed"]);
});

test("plans window See plans records tried and opens Credits", async ({ page }) => {
  await open(page, "&mockCredits=1240");
  await dialog(page).getByRole("button", { name: "See plans", exact: true }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["shown", "tried"]);
  await expect(page).toHaveURL(/\/settings\/credits/);
  await expect(page.getByRole("heading", { name: "Credits and usage" })).toBeVisible({ timeout: 10_000 });
});
