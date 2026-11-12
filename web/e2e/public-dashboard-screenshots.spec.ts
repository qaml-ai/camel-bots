import { expect, type Page, test } from "@playwright/test";

/**
 * A bot's dashboard for the people in its servers, into SHOTS_DIR (dark), to hold next to the About, About-Phone,
 * Dash-Member, Dash-Servers and Dash-Phone boards: the About page's line (a button on a phone), the sign-in card, a
 * member's view, the server menu open, a manager's view, the viewer's sheet (narrow), nobody's server, and Discord not
 * answering. Run with `SHOTS=1 npx playwright test --project=screenshots e2e/public-dashboard-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number, fullPage = true) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage, animations: "disabled" });

for (const width of [1440, 768, 390]) {
  test(`a bot's dashboard from its public page ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });

    await page.goto("/b/demo?mock=seeded&fast");
    await expect(page.getByRole("link", { name: "Open your dashboard" })).toBeVisible();
    await shot(page, "dash-01-about", width, false);

    await page.goto("/b/demo/dashboard?fast&mockSignedOut");
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
    await shot(page, "dash-02-sign-in", width, false);

    await page.goto("/b/demo/dashboard?mock=seeded&fast");
    await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
    await shot(page, "dash-03-member", width, false);
    if (width < 900) {
      await page.getByRole("button", { name: "Rowan", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Rowan" })).toBeVisible();
      await shot(page, "dash-04-sheet", width, false);
    }

    await page.goto("/b/demo/dashboard?mock=seeded&fast&mockPublicViewer=two");
    await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
    await page.getByRole("group", { name: "Server" }).getByRole("button").click();
    await expect(page.getByRole("menu")).toBeVisible();
    await shot(page, "dash-05-menu", width, false);
    await page.getByRole("menuitemradio", { name: "Dice Goblins" }).click();
    await page.getByRole("tab", { name: "Manage" }).click();
    await expect(page.getByLabel("Greeting", { exact: true })).toBeVisible();
    await shot(page, "dash-06-admin", width, false);

    await page.goto("/b/demo/dashboard?mock=seeded&fast&mockPublicViewer=none");
    await expect(page.getByText("No pages for you here yet", { exact: true })).toBeVisible();
    await shot(page, "dash-07-none", width, false);

    await page.goto("/b/demo/dashboard?mock=seeded&fast&mockPublicViewer=fail");
    await expect(page.getByText("Couldn't check your servers", { exact: true })).toBeVisible();
    await shot(page, "dash-08-discord-fail", width, false);

    await page.goto("/b/demo/dashboard?mock=seeded&fast&mockPublicPages=off");
    await expect(page.getByText("mochi has nothing for you here yet.")).toBeVisible();
    await shot(page, "dash-09-pages-off", width, false);

    // quizzy has only its admins' Settings page: a member's dashboard is empty.
    await page.goto("/b/k3j9x0qz2m/dashboard?mock=seeded&fast&mockPublic=quizzy");
    await expect(page.getByText("quizzy has nothing for you here yet.")).toBeVisible();
    await shot(page, "dash-10-empty", width, false);
  });
}
