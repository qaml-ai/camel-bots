import { expect, test, type Page } from "@playwright/test";

/**
 * The preview window's Dashboard side, each state at 1440 and 390, into SHOTS_DIR as chat-dashboard-<state>-<width>.png:
 * the channel side, the draft's pages, things to fix (closed and open), a draft that can't be shown (and its details),
 * a new bot's start card, a change not looked at yet, and "Add a page" in camel-builder's box. Run with
 * `SHOTS=1 npx playwright test e2e/discord-chat-dashboard-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const sides = (page: Page, bot: string) => panel(page, bot).getByRole("navigation", { name: "Preview" });
const channelSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: `try-${bot}` });
const dashboardSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: /^Dashboard/ });

for (const width of [1440, 390]) {
  test(`the preview window's dashboard ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    const shot = (name: string) => page.screenshot({ path: `${DIR}/chat-dashboard-${name}-${width}.png`, fullPage: false, animations: "disabled" });
    /** The chat with `bot`'s preview window showing: beside the chat, or over it on a phone. */
    const open = async (bot: string, mode = "") => {
      await page.goto(`/?mock=seeded&fast${mode}`);
      await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
      await box(page).fill(`@${bot} `);
      if (mobile) await page.getByRole("button", { name: `Try ${bot} in its test channel` }).click();
      await expect(panel(page, bot)).toBeVisible();
    };
    const mochi = panel(page, "mochi");
    const fix = mochi.getByRole("region", { name: "Things to fix" });

    // The channel side, as the window opens.
    await open("mochi");
    await expect(mochi.getByRole("heading", { name: "Welcome to #try-mochi!" })).toBeVisible();
    await shot("01-channel");

    // The Dashboard side: the draft's pages, with one thing to fix.
    await dashboardSide(page, "mochi").click();
    await expect(mochi.getByRole("cell", { name: "@rowan" })).toBeVisible();
    await expect(fix).toContainText("1 thing to fix on this dashboard.");
    await shot("02-pages");
    await mochi.getByRole("button", { name: /Tickets$/ }).click();
    await expect(mochi.getByText("No open tickets")).toBeVisible();
    await shot("03-pages-tickets");

    // Things to fix, closed and open. The window opens on the side it was left on.
    await open("mochi", "&pagesDraft=gaps");
    await expect(fix).toContainText("3 things to fix on this dashboard.");
    await shot("04-fix");
    await fix.getByRole("button", { name: /things to fix on this dashboard\./ }).click();
    await expect(fix.getByRole("listitem")).toHaveCount(3);
    await shot("05-fix-open");

    // A draft with a problem.
    await open("mochi", "&pagesDraft=broken");
    await expect(mochi.getByRole("heading", { name: "Can't show the dashboard yet." })).toBeVisible();
    await shot("06-broken");
    await mochi.getByRole("button", { name: "Details", exact: true }).click();
    await expect(mochi.getByText("Fix the draft before opening its preview")).toBeVisible();
    await shot("07-broken-open");

    // A bot with no page of its own: the start card.
    await open("penny");
    await dashboardSide(page, "penny").click();
    await expect(panel(page, "penny").getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
    // Its Settings page under the card has loaded.
    await expect(panel(page, "penny").locator('[aria-busy="true"]')).toHaveCount(0);
    await shot("08-new");

    // A page changed while the channel was showing: the dot on Dashboard.
    await open("mochi");
    await expect(mochi.getByRole("cell", { name: "@rowan" })).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.localStorage.getItem("camel-bots:dashboard-seen"))).toContain('"index":"mock-leaderboard"');
    await channelSide(page, "mochi").click();
    await open("mochi", "&pagesDraft=gaps");
    await expect(sides(page, "mochi").getByRole("img", { name: "Changed since you looked" })).toBeVisible();
    await shot("09-unseen");

    // "Add a page": the start of the message, in camel-builder's box.
    await dashboardSide(page, "mochi").click();
    await expect(fix).toContainText("3 things to fix on this dashboard.");
    await mochi.getByRole("button", { name: "Add a page" }).click();
    await expect(box(page)).toHaveValue("@mochi Add a page to mochi's dashboard that ");
    await shot("10-add-a-page");
  });
}
