import { expect, type Page, test } from "@playwright/test";

/** Every screen, light and dark, at 1440 and 390, into SHOTS_DIR. Run with `npm run shots`. */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string, width: number, theme: string) =>
  page.screenshot({ path: `${DIR}/${name}-${width}-${theme}.png`, fullPage: false, animations: "disabled" });

async function tryRoll(page: Page) {
  const input = page.getByRole("combobox", { name: /Message #try-/ });
  await expect(page.getByText(/Try \/roll/)).toBeVisible();
  await input.fill("/roll sides:20 count:2");
  await input.press("Enter");
  await expect(page.getByText(/rolled/).first()).toBeVisible();
  await input.fill("/stats");
  await input.press("Enter");
  await expect(page.getByText("Only you can see this").first()).toBeVisible();
  await input.fill("/roll sides:0");
  await input.press("Enter");
  await expect(page.getByRole("alert")).toBeVisible();
  await page.getByRole("button", { name: "Show details" }).click();
  await input.fill("/");
}

for (const theme of ["dark", "light"] as const) {
  for (const width of [1440, 390]) {
    test(`screens ${theme} ${width}`, async ({ page }) => {
      test.setTimeout(120_000);
      const mobile = width < 600;
      await page.setViewportSize({ width, height: mobile ? 844 : 900 });
      await page.addInitScript((value) => localStorage.setItem("camel-bots:theme", value), theme);

      await page.goto("/?ui=classic&mock=new&fast");
      await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
      await shot(page, "01-landing", width, theme);

      await page.goto("/?ui=classic&mock=empty&fast");
      await page.getByRole("button", { name: "🎲 Dice roller" }).click();
      await shot(page, "02-home-empty", width, theme);

      await page.goto("/?ui=classic&mock=seeded&fast");
      await expect(page.getByText("mochi", { exact: true })).toBeVisible();
      await shot(page, "03-home", width, theme);

      await page.getByRole("link", { name: /New bot/ }).click();
      await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
      await shot(page, "04-describe", width, theme);

      // A new bot, mid-build (at real speed) and then built.
      await page.evaluate(() => sessionStorage.setItem("camel-bots:mock:fast", "0"));
      await page.getByRole("button", { name: "🎲 Dice roller" }).click();
      await page.getByRole("button", { name: "Create bot" }).click();
      await expect(page.getByText(/Editing bot\.ts/).first()).toBeVisible({ timeout: 15_000 });
      await shot(page, "05-builder-working", width, theme);
      await expect(page.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 15_000 });
      await page.evaluate(() => sessionStorage.setItem("camel-bots:mock:fast", "1"));
      await shot(page, "06-builder-built", width, theme);

      await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast");
      if (mobile) await page.getByRole("tab", { name: "Try it" }).click();
      await tryRoll(page);
      await shot(page, "07-builder-try", width, theme);

      await page.goto("/bots/bot_penny?ui=classic&fast");
      await page.getByRole("button", { name: /^Add/ }).first().click();
      await page.getByRole("combobox", { name: "Server" }).click();
      await shot(page, "08-add-pick-server", width, theme);
      await page.getByRole("option", { name: /Cozy Corner/ }).click();
      await page.getByRole("combobox", { name: "Channel" }).click();
      await page.getByRole("option", { name: /general/ }).first().click();
      await shot(page, "09-add-confirm", width, theme);
      await page.getByRole("button", { name: /to #general/ }).click();
      await expect(page.getByRole("heading", { name: /is live in/ })).toBeVisible();
      await page.waitForTimeout(600);
      await shot(page, "10-add-success", width, theme);

      await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast&tab=dashboard");
      await expect(page.getByRole("tab", { name: "Activity" })).toBeVisible();
      await expect(page.getByRole("list", { name: "Activity" }).getByRole("listitem").first()).toBeVisible();
      await shot(page, "11-dashboard", width, theme);
      await page.getByRole("tab", { name: "Logs" }).click();
      await expect(page.getByRole("list", { name: "Logs" })).toBeVisible();
      await shot(page, "12-dashboard-logs", width, theme);
      await page.getByRole("tab", { name: "Versions" }).click();
      await shot(page, "13-dashboard-versions", width, theme);
      await page.getByRole("tab", { name: "Settings" }).click();
      await shot(page, "14-dashboard-settings", width, theme);

      if (mobile) await page.getByRole("tab", { name: "Chat" }).click();
      else await page.getByRole("button", { name: "Build" }).click();
      await page.getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Code" }).click();
      await expect(page.getByRole("dialog").getByText("export default")).toBeVisible();
      await shot(page, "15-code", width, theme);
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Versions" }).click();
      await expect(page.getByRole("dialog").getByText("Version 1")).toBeVisible();
      await shot(page, "16-versions", width, theme);
    });
  }
}
