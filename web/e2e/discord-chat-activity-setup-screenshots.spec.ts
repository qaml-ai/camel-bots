import { expect, test, type Page } from "@playwright/test";

/**
 * camel-builder's in-Discord setup card, each state at 1920×1080 and 375×812, into SHOTS_DIR as
 * chat-activity-<state>-<width>.png: waiting (none done, then 2 of 4), the window over the chat (steps 1 and 3), closed
 * before it was ready, camelBot's, all 4 done, and the Dashboard tab's Setup details with another redirect.
 * `SHOTS=1 SHOTS_DIR=… npx playwright test --project=screenshots e2e/discord-chat-activity-setup-screenshots.spec.ts`
 */
test.skip(process.env.SHOTS !== "1", "Set SHOTS=1 to capture camel-builder's in-Discord setup card.");
const dir = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const card = (page: Page) => page.getByRole("article", { name: "camel-builder" }).last();

for (const [width, height] of [[1920, 1080], [375, 812]] as const) {
  test(`camel-builder's in-Discord setup card at ${width}px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    const dialog = page.getByRole("dialog");
    const shot = async (state: string) => {
      await page.mouse.move(1, 1);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      if (await dialog.isVisible()) await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)).then(() => undefined));
      await page.screenshot({ path: `${dir}/chat-activity-${state}-${width}.png`, animations: "disabled" });
    };
    /** The chat, after asking camel-builder to set up `bot`'s dashboard inside Discord. */
    const ask = async (bot: string, query = "") => {
      await page.goto(`/?mock=activity&fast${query}`);
      await box(page).fill(`@${bot} set up its dashboard inside Discord`);
      await box(page).press("Enter");
      await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", /^(ready|input_required)$/);
    };

    await ask("juniper", "&mockActivity=todo");
    await expect(card(page).getByRole("button", { name: "Not now" })).toBeVisible();
    await shot("waiting");
    await card(page).getByRole("button", { name: "Set it up" }).click();
    await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
    await shot("window-step-1");
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByRole("button", { name: "Next" }).click();
    await expect(dialog.getByText("Step 3 of 4")).toBeVisible();
    await shot("window-step-3");
    await page.keyboard.press("Escape");
    await expect(page.getByText("OK, it can wait.")).toBeVisible();
    await shot("closed");

    await page.addInitScript(() => localStorage.setItem("camelbots.inDiscord.mapping.1300000000000000099", "1"));
    await ask("juniper", "&mockActivity=on");
    await expect(card(page)).toContainText("2 of 4 done.");
    await shot("waiting-progress");

    await ask("mochi");
    await expect(card(page).getByRole("link", { name: "Try it in Discord" })).toBeVisible();
    await shot("camel");

    await ask("juniper", "&mockActivity=done");
    await expect(page.getByText("already opens inside Discord")).toBeVisible();
    await shot("done");

    // Setup details lives on the Dashboard tab: a redirect that isn't ours has no tick.
    await page.goto("/bots/bot_juniper?mock=activity&mockActivity=done-other&fast&tab=dashboard");
    await page.getByTestId("in-discord").getByRole("button", { name: "Setup details" }).click();
    await expect(dialog.getByText("Discord has another link. Add camelBots' too.")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    await shot("details-other");
  });
}
