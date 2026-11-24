import { expect, type Page, test } from "@playwright/test";

/**
 * The Discord Activity's shell (src/activity) into SHOTS_DIR, dark: a member's page, a manager's with Settings, the
 * picker, a DM, no bots (a member, a server's manager, a bot's owner with one bot and with two), and the error. Each
 * at Discord's focused view on a computer (1280×720), its
 * picture-in-picture (400×225) and a phone (390×844, with Discord's safe areas). Run with
 * `SHOTS=1 npx playwright test --project=screenshots e2e/activity-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const SIZES = [
  { name: "focused", width: 1280, height: 720 },
  { name: "pip", width: 400, height: 225 },
  { name: "phone", width: 390, height: 844 },
] as const;

const open = (page: Page, query: string) => page.goto(`/activity.html?mock=seeded&fast&${query}`);

for (const size of SIZES) {
  test(`the Activity's screens, ${size.name}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: size.width, height: size.height });
    // A phone's Discord sets its safe areas on the frame (the status bar, the home bar).
    if (size.name === "phone") await page.addInitScript(() => {
      document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.style.setProperty("--discord-safe-area-inset-top", "47px");
        document.documentElement.style.setProperty("--discord-safe-area-inset-bottom", "34px");
      });
    });
    const shot = (name: string) => page.screenshot({ path: `${DIR}/${name}-${size.name}.png`, animations: "disabled" });

    await open(page, "mockActivity=member");
    await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
    await shot("01-member");

    await open(page, "mockActivity=manager");
    await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
    await page.getByRole("tab", { name: "Manage" }).click();
    await expect(page.getByRole("button", { name: "Open settings" })).toBeVisible();
    await shot("02-manager-settings");
    // The Settings card on its own page, the one a bot is given: in view at every size.
    await open(page, "mockActivity=picker");
    await page.getByRole("button", { name: "quizzy" }).click();
    await expect(page.getByRole("button", { name: "Open settings" })).toBeVisible();
    await shot("07-settings-card");

    // Switch bot: a card over the page on a computer, the frame's sheet on a phone; none in picture-in-picture.
    if (size.name !== "pip") {
      await open(page, "mockActivity=member");
      await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
      await page.getByRole("button", { name: "Switch bot" }).click();
      await expect(page.getByRole("dialog", { name: "Pick a bot" })).toBeVisible();
      await page.waitForTimeout(250);
      await shot("08-switch-bot");
    }

    await open(page, "mockActivityStale");
    await expect(page.getByText("This screen was updated. Close it and open it again to see the newest version.")).toBeVisible();
    await shot("09-updated");

    // A page's channel picker, its list through the Activity's own routes.
    await open(page, "mockActivity=manager&mockPages=kit3&mockActivityPage=giveaways");
    await page.getByRole("button", { name: "Start a giveaway" }).first().click();
    await page.getByRole("alertdialog").getByRole("combobox", { name: "Post it in" }).click();
    await expect(page.getByRole("option", { name: /giveaways/ })).toBeVisible();
    await page.waitForTimeout(250);
    await shot("10-picker");

    await open(page, "mockActivity=picker");
    await expect(page.getByRole("heading", { name: "Pick a bot" })).toBeVisible();
    await shot("03-picker");

    await open(page, "mockActivity=dm");
    await expect(page.getByRole("heading", { name: "Open this in a server" })).toBeVisible();
    await shot("04-dm");

    await open(page, "mockActivity=none");
    await expect(page.getByRole("heading", { name: "No bot pages yet" })).toBeVisible();
    await shot("05-no-bots");

    await open(page, "mockActivity=none-manager");
    await expect(page.getByRole("heading", { name: "Make a bot for this server" })).toBeVisible();
    await shot("05b-no-bots-manager");

    await open(page, "mockActivity=none-owner");
    await expect(page.getByRole("heading", { name: "Shift Tracker has no page yet" })).toBeVisible();
    await shot("05c-no-bots-owner");

    await open(page, "mockActivity=none-owners");
    await expect(page.getByRole("heading", { name: "Your bots here have no page yet" })).toBeVisible();
    await shot("05d-no-bots-owners");

    await open(page, "mockActivity=error");
    await expect(page.getByRole("heading", { name: "Couldn't open this" })).toBeVisible();
    await shot("06-error");

    // Without `fast` the mock Discord takes 300ms to answer: the dots.
    await page.goto("/activity.html?mock=seeded&mockActivity=member");
    await expect(page.getByRole("status")).toBeVisible();
    await shot("00-loading");
  });
}
