import { expect, type Page, test } from "@playwright/test";

/**
 * The Dashboard tab's "Show it in Discord" card on an own-app bot in each state (dark only), at 1440 and 390, into
 * SHOTS_DIR. Run with `SHOTS=1 npx playwright test --project=screenshots e2e/activity-card-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage: false, animations: "disabled" });

for (const width of [1440, 390]) {
  test(`the Show it in Discord card ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    const open = async (state: string) => {
      await page.goto(`/bots/bot_juniper?mock=activity&mockActivity=${state}&fast&tab=dashboard`);
      const region = page.getByRole("region", { name: "Dashboard", exact: true });
      await expect(region.getByRole("listitem").first()).toBeVisible();
      return region;
    };
    let region = await open("todo");
    await expect(region.getByText("Show it in Discord")).toBeVisible();
    await region.getByText("Show it in Discord").scrollIntoViewIfNeeded();
    await shot(page, "activity-1-todo", width);
    // The client secret step opens Settings.
    await region.getByRole("button", { name: /Give camelBots your app's client secret/ }).click();
    await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");

    region = await open("some");
    await region.getByText("Show it in Discord").scrollIntoViewIfNeeded();
    await shot(page, "activity-2-some", width);

    region = await open("done");
    await expect(region.getByText("On in Discord")).toBeVisible();
    await region.getByText("On in Discord").scrollIntoViewIfNeeded();
    await shot(page, "activity-3-done", width);
    await region.getByRole("button", { name: "Show steps" }).click();
    await expect(region.getByRole("button", { name: "Hide steps" })).toBeVisible();
    await region.getByText("Show it in Discord").scrollIntoViewIfNeeded();
    await shot(page, "activity-4-done-open", width);
  });
}
