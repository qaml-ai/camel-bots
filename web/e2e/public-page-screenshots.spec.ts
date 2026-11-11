import { expect, type Page, test } from "@playwright/test";

/**
 * A bot's public page (/b/<code>), its Terms and Privacy Policy, and the link card on its owner's Dashboard tab with the
 * edit window (dark only), into SHOTS_DIR, to hold next to the About boards. Run with
 * `SHOTS=1 npx playwright test --project=screenshots e2e/public-page-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number, fullPage = true) =>
  page.screenshot({ path: `${DIR}/${name}-${width}.png`, fullPage, animations: "disabled" });

for (const width of [1440, 768, 390]) {
  test(`the public page and the owner's link card ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });

    await page.goto("/b/demo?fast");
    await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
    // What it can do in a server starts open when it asks for more than reading and sending.
    await expect(page.getByText("Delete messages")).toBeVisible();
    await shot(page, "about-01", width);
    await shot(page, "about-02-open", width);
    await page.getByRole("button", { name: "Report this bot" }).click();
    await expect(page.getByRole("dialog", { name: "Report mochi" })).toBeVisible();
    await shot(page, "about-03-report", width, false);

    await page.goto("/b/demo?fast&mockPublicAsks=none");
    await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
    await shot(page, "about-04-asks-nothing", width);

    await page.goto("/b/gone?fast");
    await expect(page.getByRole("heading", { name: "This link doesn't work anymore" })).toBeVisible();
    await shot(page, "about-05-link-off", width, false);

    // Ten commands, all shown: an emoji and descenders in each description, to see that nothing is cut.
    await page.goto("/b/demo?fast&mockPublicCommands=10");
    await page.getByRole("button", { name: "Show 4 more" }).click();
    await expect(page.getByText("/mochi cmd10")).toBeVisible();
    await shot(page, "about-06-ten-commands", width);

    const tab = page.getByRole("region", { name: "Dashboard", exact: true });
    await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard&mockPublic=mochi");
    await expect(tab.getByRole("heading", { name: "mochi's link" })).toBeVisible();
    await expect(tab.getByRole("listitem").first()).toBeVisible();
    await tab.scrollIntoViewIfNeeded();
    await shot(page, "owner-01-link-on", width, false);
    await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard");
    await expect(tab.getByRole("heading", { name: "A page anyone can open" })).toBeVisible();
    await expect(tab.getByRole("listitem").first()).toBeVisible();
    await tab.scrollIntoViewIfNeeded();
    await shot(page, "owner-02-link-off", width, false);
  });

  test(`Terms, Privacy, an owner's own text, a bot on its own app, and the edit window ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });

    await page.goto("/b/demo/terms?fast");
    await expect(page.getByRole("heading", { name: "Using mochi", level: 2 })).toBeVisible();
    await shot(page, "text-01-terms", width);
    await page.goto("/b/demo/privacy?fast");
    await expect(page.getByRole("heading", { name: "What mochi sees", level: 2 })).toBeVisible();
    await shot(page, "text-02-privacy", width);
    await page.goto("/b/demo/privacy?fast&mockPublicTexts=edited");
    await expect(page.getByText("Written by mochi's maker, not camelAI.").first()).toBeVisible();
    await shot(page, "text-03-privacy-edited", width);

    // juniper, on its own app (`?mock=apps`): its page and its owner's card.
    await page.goto("/b/k3j9x0qz2m?mock=apps&fast");
    await expect(page.getByRole("heading", { name: "juniper", level: 1 })).toBeVisible();
    await shot(page, "about-07-own-app", width);
    const tab = page.getByRole("region", { name: "Dashboard", exact: true });
    await page.goto("/bots/bot_juniper?mock=apps&fast&tab=dashboard");
    await expect(tab.getByText("In the Developer Portal, under General Information, paste the Terms link into “Terms of Service URL” and the Privacy link into “Privacy Policy URL”.")).toBeVisible();
    await tab.scrollIntoViewIfNeeded();
    await shot(page, "owner-03-own-app", width, false);
    await tab.getByRole("button", { name: "Edit Privacy Policy" }).click();
    const edit = page.getByRole("dialog", { name: "Edit Privacy Policy" });
    await expect(edit.getByRole("textbox")).toHaveValue(/^What juniper sees/);
    await shot(page, "owner-04-edit", width, false);
    await page.goto("/bots/bot_juniper?mock=apps&fast&tab=dashboard&mockPublicTexts=edited");
    await expect(tab.getByText(/^Written by you\. Updated /).first()).toBeVisible();
    await tab.getByRole("button", { name: "Edit Terms of Service" }).click();
    await expect(page.getByRole("dialog", { name: "Edit Terms of Service" }).getByRole("button", { name: "Use the ready-made one" })).toBeVisible();
    await shot(page, "owner-05-edit-edited", width, false);
    // Asked first: their text would be deleted.
    await page.getByRole("dialog", { name: "Edit Terms of Service" }).getByRole("button", { name: "Use the ready-made one" }).click();
    await expect(page.getByRole("alertdialog", { name: "Go back to the ready-made one?" })).toBeVisible();
    await shot(page, "owner-06-reset-ask", width, false);
    // An owner's Terms pasted from an AI chat, as strangers read them.
    await page.goto("/b/demo/terms?fast&mockPublicTexts=edited");
    await expect(page.getByRole("heading", { name: "2. No cheating", level: 2 })).toBeVisible();
    await shot(page, "text-04-terms-markdown", width);
  });
}
