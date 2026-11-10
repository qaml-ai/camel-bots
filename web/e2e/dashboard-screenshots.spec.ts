import { expect, type Page, test } from "@playwright/test";

/**
 * The owner's Dashboard tab and a bot's dashboard at full size (dark only), at 1440 and 390, into SHOTS_DIR, to hold
 * next to their design boards. Run with `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage: false, animations: "disabled" });

for (const width of [1440, 390]) {
  test(`the Dashboard tab and the dashboard at full size ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });

    // The tab: a bot with pages, the same with a page that is only in its draft, and a bot with none of its own.
    const tab = async (name: string, bot: string, extra = "") => {
      await page.goto(`/bots/${bot}?mock=seeded&fast&tab=dashboard${extra}`);
      const region = page.getByRole("region", { name: "Dashboard", exact: true });
      await expect(region.getByRole("listitem").first()).toBeVisible();
      await shot(page, `${name}-top`, width);
      // On a phone the list starts below the bot's header.
      await region.getByRole("listitem").last().scrollIntoViewIfNeeded();
      await shot(page, name, width);
    };
    await tab("dash-01-tab", "bot_mochi");
    await tab("dash-02-tab-not-live", "bot_mochi", "&mockDraft=changed");
    await tab("dash-03-tab-new", "bot_quizzy");

    // At full size: what is live.
    await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast");
    await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
    await expect(page.getByRole("img", { name: "Points per day" })).toBeVisible();
    await shot(page, "dash-04-full-live", width);

    // The draft under its bar, the "View as" menu, and the draft as a member and as a server admin.
    await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&preview=true&mockDraft=changed");
    await expect(page.getByRole("button", { name: /^Publish/ })).toBeVisible();
    await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
    await shot(page, "dash-05-full-preview", width);
    await page.getByRole("button", { name: "View as you, the owner", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "Sam, a member" })).toBeVisible();
    await shot(page, "dash-06-view-as-menu", width);
    await page.getByRole("menuitemradio", { name: "Sam, a member" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Viewing as Sam" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
    await shot(page, "dash-07-as-member", width);
    await page.getByRole("button", { name: "View as Sam, a member", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "You, as a server admin" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Viewing as a server admin" })).toBeVisible();
    await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
    await shot(page, "dash-08-as-admin", width);
  });
}
