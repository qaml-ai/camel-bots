import { expect, test } from "@playwright/test";
import { pasteSecret, sampleToken } from "./in-discord-helpers";

/** SHOTS=1 SHOTS_DIR=/path/to/shots npx playwright test --project=screenshots e2e/in-discord-screenshots.spec.ts */
test.skip(process.env.SHOTS !== "1", "Set SHOTS=1 to capture the in-Discord setup.");
const dir = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";

for (const width of [1920, 375]) {
  test(`dashboard in Discord at ${width}px`, async ({ page, context }) => {
    test.setTimeout(120_000);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height: width === 375 ? 812 : 1080 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    const card = page.getByTestId("in-discord"), dialog = page.getByRole("dialog");
    const button = (name: string) => dialog.getByRole("button", { name, exact: true });
    const field = dialog.getByLabel("Juniper's Client Secret", { exact: true });
    const open = async (mode: string, extra = "", bot = "juniper") => {
      await page.goto(`/bots/bot_${bot}?mock=activity&mockActivity=${mode}&fast&tab=dashboard${extra}`);
      await expect(card).toBeVisible();
    };
    const shot = async (state: string) => {
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      if (!(await dialog.isVisible())) await card.evaluate(el => { el.scrollIntoView({ block: "center" }); });
      await page.screenshot({ path: `${dir}/in-discord-${state}-${width}.png`, animations: "disabled" });
    };
    await open("todo");
    await shot("discover-own");
    await card.getByRole("button", { name: "Set it up" }).click();
    await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
    await shot("step-1");
    await button("Copy").click();
    await expect(button("Copied")).toBeVisible();
    await shot("step-1-checked");
    await button("Next").click();
    await shot("step-2");
    await button("Check now").click();
    await expect(dialog.getByText("Activities are on for Juniper.")).toBeVisible();
    await shot("step-2-checked");
    await button("Next").click();
    await shot("step-3");

    // Discord can already have the redirect while the owner is replacing a removed secret.
    await page.goto("/bots/bot_juniper?mock=activity&mockActivity=some&fast&tab=settings");
    await page.getByRole("tabpanel").getByRole("button", { name: "Turn off", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Turn off", exact: true }).click();
    await expect(page.getByRole("button", { name: /Set it up.*Add to Discord/ })).toBeVisible();
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await card.getByRole("button", { name: "Continue setup" }).click();
    await expect(dialog.getByText("Discord has the redirect.")).toBeVisible();
    for (const [suffix, value, message] of [
      ["client-id", "1300000000000000099", "That's Juniper's Client ID"],
      ["token", sampleToken, "That's Juniper's bot token"],
      ["wrong", "wrong-example-value", "Discord didn't accept"],
      ["offline", "offline-example-value", "We couldn't reach Discord"],
    ]) {
      await pasteSecret(field, value);
      await expect(dialog.getByRole("alert")).toContainText(message);
      await dialog.getByRole("alert").scrollIntoViewIfNeeded();
      await shot(`step-3-${suffix}`);
    }
    await field.fill("accepted-example-value");
    await button("Save").click();
    await expect(dialog.getByText("Juniper's Client Secret is saved. Discord accepted it.")).toBeVisible();
    await shot("step-3-saved");
    await button("Next").click();
    await expect(dialog.getByText("Cozy Corner · 12 members")).toBeVisible();
    await shot("step-4-waiting");
    await button("Didn't open?").click();
    await button("Show step 1").scrollIntoViewIfNeeded();
    await shot("step-4-help");
    await button("Finish later").click();

    await open("on");
    await expect(card).toContainText("2 of 4 done. Next, add the Client Secret.");
    await shot("continue");
    await open("todo", "&mockRefresh=off&setup=discord");
    await button("Check now").click();
    await expect(dialog).toContainText("Not on yet.");
    await shot("step-2-off");
    await open("secret", "&setup=discord");
    await button("Next").click();
    await expect(button("Replace it")).toBeVisible();
    await shot("step-3-has-secret");

    await open("some", "&mockGuilds=big&setup=discord");
    await expect(dialog).toContainText("All of Juniper's servers");
    await shot("step-4-none");
    await open("some", "&mockActivitySeen=soon&setup=discord");
    await expect(dialog.getByRole("heading", { name: "It works" })).toBeVisible({ timeout: 12_000 });
    await shot("finished");
    await button("Done").click();
    await shot("done-own");
    await card.getByRole("button", { name: "More" }).click();
    await shot("done-own-more");
    await card.getByRole("button", { name: "Less" }).click();
    await card.getByRole("button", { name: "Setup details" }).click();
    await expect(dialog.getByRole("heading", { name: "Setup details" })).toBeVisible();
    await shot("done-own-details");
    await open("todo", "&mockPublic=mochi", "mochi");
    await shot("discover-shared");
    await context.route("https://discord.com/channels/**", route => route.fulfill({ body: "" }));
    const popup = page.waitForEvent("popup");
    await card.getByRole("link", { name: "Try it in Discord" }).click();
    await (await popup).close();
    await expect(card).toContainText("On camelBot. Nothing to set up.");
    await shot("done-shared");
  });
}
