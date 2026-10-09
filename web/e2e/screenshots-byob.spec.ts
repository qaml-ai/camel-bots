import { expect, type Page, test } from "@playwright/test";

/** The "your own Discord app" screens, light and dark, at 1440 and 390, into SHOTS_DIR. Run with `npm run shots`. */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");
const TOKEN = "MTMwMDAwMDAwMDAwMDAwMDA0Mg.GmOcK1.mockSecretPartOfTheTokenDoNotU";

const shot = (page: Page, name: string, width: number, theme: string, fullPage = false) =>
  page.screenshot({ path: `${DIR}/${name}-${width}-${theme}.png`, fullPage, animations: "disabled" });

for (const theme of ["dark", "light"] as const) {
  for (const width of [1440, 390]) {
    test(`own app ${theme} ${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const mobile = width < 600;
      await page.setViewportSize({ width, height: mobile ? 844 : 900 });
      await page.addInitScript((value) => localStorage.setItem("camel-bots:theme", value), theme);
      await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast&tab=dashboard");
      if (mobile) await page.getByRole("button", { name: "More" }).click().then(() => page.getByRole("menuitem", { name: "Settings" }).click()).then(() => page.getByRole("button", { name: "Use your own app" }).click());
      else await page.getByRole("tab", { name: "Discord app" }).click();
      if (!mobile) {
        await expect(page.getByRole("heading", { name: /part of camel bots/ })).toBeVisible();
        await shot(page, "20-identity-shared", width, theme);
        await page.getByRole("button", { name: "Use your own Discord app" }).click();
      } else {
        await page.getByRole("button", { name: "Use your own Discord app" }).click();
      }
      const dialog = page.getByRole("dialog", { name: "Use your own Discord app" });
      await expect(dialog).toBeVisible();
      await shot(page, "21-connect-empty", width, theme);
      await dialog.getByLabel("Bot token").fill(TOKEN);
      await expect(dialog.getByLabel("Token works")).toBeVisible();
      await shot(page, "22-connect-found", width, theme);
      await dialog.getByRole("button", { name: /^Connect / }).click();
      await expect(dialog.getByRole("button", { name: "Done" })).toBeVisible();
      await shot(page, "23-connect-servers", width, theme);
      await dialog.getByRole("button", { name: "Done" }).click();
      // The bot now has its app's name.
      const editor = page.getByRole("region", { name: /'s Discord app$/ });
      await expect(editor).toBeVisible();
      await editor.getByLabel("Custom status").fill("Rolling for initiative");
      await editor.getByLabel("About me").fill("I roll dice for the party. Try /roll.");
      await shot(page, "24-app-editor", width, theme, true);
    });
  }
}
