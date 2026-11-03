import { expect, test, type Page } from "@playwright/test";
import { TEMPLATE_STARTS } from "../../src/shared/template-starts";

for (const width of [1440, 390]) test.describe(`template start at ${width}px`, () => {
  test.use({ viewport: { width, height: 900 } });
  const onBot = (page: Page, name: string) => expect(width === 1440
    ? page.getByRole("region", { name: `${name}'s test channel` })
    : page.getByRole("button", { name: `Try ${name} in its test channel` })).toBeVisible();
  test("starts silently, sends a picked answer, and keeps the answered card above that message", async ({ page }) => {
    await page.goto("/new?start=template_link&mockTemplate=dnd&add=crits&mock=empty&fast");
    const title = page.getByText(TEMPLATE_STARTS.dnd.title, { exact: true });
    await expect(title).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    const row = page.getByRole("article", { name: "camel-builder", exact: true }).filter({ has: title });
    await expect(row.getByRole("button").first()).toHaveText("Add what I picked");
    await expect(row.getByRole("button", { name: "Add it as it is" })).toBeVisible();
    // The chat column stays inside a phone too; long copy and options wrap there.
    const bounds = await row.boundingBox();
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    await row.getByRole("button", { name: "Add what I picked" }).click();
    await expect(row.getByRole("button")).toHaveCount(0);
    await expect(title).toHaveCount(1);
    const message = page.getByRole("article").filter({ hasText: /@\w+ Cheer every natural 20/ });
    await expect(message.first()).toBeVisible();
    await expect(page.getByRole("log", { name: "Messages with camel-builder" })).not.toContainText("<template-start>");
  });
  test("opens on the new bot over an account's older bots, and again after a reload", async ({ page }) => {
    await page.goto("/new?start=template_link&mockTemplate=dnd&add=crits&mock=seeded&fast");
    const title = page.getByText(TEMPLATE_STARTS.dnd.title, { exact: true });
    const row = page.getByRole("article", { name: "camel-builder", exact: true }).filter({ has: title });
    await expect(row.getByText(TEMPLATE_STARTS.dnd.title, { exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Add it as it is" })).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await onBot(page, "dice");
    await page.reload();
    await expect(row.getByText(TEMPLATE_STARTS.dnd.title, { exact: true })).toBeVisible();
    await expect(title).toHaveCount(1);
    await onBot(page, "dice");
    await expect(page.getByRole("log", { name: "Messages with camel-builder" })).not.toContainText("<template-start>");
  });
});
