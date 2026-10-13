import { expect, type Page, test } from "@playwright/test";

/** Every screen (dark only), at 1440 and 390, into SHOTS_DIR. Run with `npm run shots`. */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage: false, animations: "disabled" });

for (const width of [1440, 390]) {
  test(`screens ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });

    await page.goto("/?mock=new&fast");
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    await shot(page, "01-signed-out", width);

    // The create flow, a step at a time.
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
    await page.getByRole("button", { name: "Dice roller", exact: true }).click();
    await shot(page, "02-create-describe", width);
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
    await shot(page, "03-create-app", width);

    // Home: the chat with camel-builder.
    await page.goto("/?mock=seeded&fast");
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await shot(page, "04-chat", width);

    // A bot's page and its tabs.
    await page.goto("/bots/bot_quizzy?mock=seeded&fast");
    await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
    await shot(page, "05-bot-activity", width);
    for (const [index, tab] of ["Versions", "Channels", "Settings"].entries()) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("tabpanel")).toBeVisible();
      await shot(page, `${String(6 + index).padStart(2, "0")}-bot-${tab.toLowerCase()}`, width);
    }

    // Switch app, on a bot with apps to pick from.
    await page.goto("/bots/bot_mochi?mock=apps&fast");
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "Change" }).click();
    await expect(page.getByRole("dialog", { name: "Switch mochi's app" })).toBeVisible();
    await shot(page, "09-switch-app", width);

    // The team's dashboard, each tab's whole page.
    await page.goto("/ops?mock=seeded&fast&mockOps=team");
    await expect(page.getByRole("table", { name: "Share of each sign-up week who came back, by weeks since they signed up" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/10-ops-growth-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Usage" }).click();
    await expect(page.getByRole("table", { name: "Bots" }).getByRole("row").nth(1)).toBeVisible();
    await expect(page.getByRole("table", { name: "Largest servers" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/11-ops-usage-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Support" }).click();
    await expect(page.getByRole("table", { name: "People who got stuck" }).getByRole("row").nth(1)).toBeVisible();
    await expect(page.getByRole("table", { name: "Needs a look" })).toBeVisible();
    await page.screenshot({ path: `${DIR}/11b-ops-support-${width}.png`, fullPage: true, animations: "disabled" });
    await page.getByRole("tab", { name: "Health" }).click();
    await expect(page.getByRole("region", { name: "Bot profiler" }).getByRole("meter")).toBeVisible();
    await expect(page.getByRole("region", { name: "Watcher findings" }).getByRole("listitem")).toHaveCount(3);
    await page.screenshot({ path: `${DIR}/12-ops-health-${width}.png`, fullPage: true, animations: "disabled" });
    // Just after a release: before the profiler's first rounds and the servers' first count, the cards say so.
    await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=usage");
    await expect(page.getByRole("region", { name: "Largest servers" }).getByText(/^Shows after the next count/)).toBeVisible();
    await page.screenshot({ path: `${DIR}/13-ops-usage-fresh-${width}.png`, fullPage: true, animations: "disabled" });
    // A week like production's: many bots flagged, many people stuck; the 10 most serious first.
    await page.goto("/ops?mock=seeded&fast&mockOps=busy&tab=support");
    await expect(page.getByRole("button", { name: /^Show all \d+$/ }).first()).toBeVisible();
    await page.screenshot({ path: `${DIR}/14-ops-support-busy-${width}.png`, fullPage: true, animations: "disabled" });
  });
}
