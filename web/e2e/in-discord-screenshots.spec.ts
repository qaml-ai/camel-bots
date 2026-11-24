import { expect, test, type Page } from "@playwright/test";
import { pasteSecret, sampleToken } from "./in-discord-helpers";

/** SHOTS=1 SHOTS_DIR=/path/to/shots npx playwright test --project=screenshots e2e/in-discord-screenshots.spec.ts */
test.skip(process.env.SHOTS !== "1", "Set SHOTS=1 to capture the in-Discord setup.");
const dir = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";

async function capture(page: Page, state: string, size: string | number) {
  await page.mouse.move(1, 1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const dialog = page.getByRole("dialog");
  if (await dialog.isVisible()) {
    await dialog.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)).then(() => undefined));
  } else {
    await page.getByTestId("in-discord").evaluate(el => el.scrollIntoView({ block: "center" }));
  }
  await page.screenshot({ path: `${dir}/in-discord-${state}-${size}.png`, animations: "disabled" });
}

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
    const shot = (state: string) => capture(page, state, width);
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

    await open("redirect", "&setup=discord");
    await expect(dialog.getByText("Discord has the redirect.")).toBeVisible();
    for (const [suffix, value, message] of [
      ["client-id", "1300000000000000099", "That's Juniper's Client ID"],
      ["token", sampleToken, "That's Juniper's bot token"],
      ["wrong", "wrong-example-value", "Discord didn't accept"],
      ["offline", "offline-example-value", "We couldn't reach Discord"],
    ]) {
      await pasteSecret(field, value);
      await expect(dialog.getByRole("alert")).toContainText(message);
      if (width === 375 && suffix === "client-id") {
        // Capture the highlighted Client ID in the sketch, then the whole field and its correction below.
        await dialog.locator(".pk-cred").evaluate(el => el.scrollIntoView({ block: "center" }));
        await shot("step-3-client-id");
        const box = dialog.locator(".secret-form");
        await box.evaluate(el => el.scrollIntoView({ block: "end" }));
        await expect(box).toBeInViewport({ ratio: 1 });
        await shot("step-3-client-id-scrolled");
      } else {
        await dialog.getByRole("alert").scrollIntoViewIfNeeded();
        await shot(`step-3-${suffix}`);
      }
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

for (const [width, height] of [[1440, 800], [1366, 660]]) {
  test(`step 3 on a ${width}×${height} laptop`, async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.addInitScript(() => localStorage.setItem("camelbots.inDiscord.mapping.1300000000000000099", "1"));
    const dialog = page.getByRole("dialog");
    const box = dialog.locator(".secret-form");
    await page.goto("/bots/bot_juniper?mock=activity&mockActivity=on&setup=discord&fast");
    await expect(dialog.getByText("Step 3 of 4")).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: /auth\/install\/callback$/ })).toHaveValue("https://bots.camelai.com/auth/install/callback");
    await capture(page, "step-3", `${width}x${height}`);
    // Copying the redirect keeps Open OAuth2 in view; coming back from Discord brings the secret box up.
    await dialog.getByRole("button", { name: "Copy", exact: true }).click();
    // (At 660 tall, reaching Copy already scrolls Open OAuth2 away.)
    if (height >= 800) await expect(dialog.getByRole("link", { name: /Open OAuth2/ })).toBeInViewport();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(box).toBeInViewport({ ratio: 1 });

    await page.goto("/bots/bot_juniper?mock=activity&mockActivity=redirect&setup=discord&fast");
    await expect(dialog.getByText("Discord has the redirect.")).toBeVisible();
    await expect(box).toBeInViewport({ ratio: 1 });

    // A redirect that isn't ours (https://127.0.0.1) is enough for the Activity: the secret box shows at once too.
    await page.goto("/bots/bot_juniper?mock=activity&mockActivity=other&setup=discord&fast");
    await expect(dialog.getByText("Juniper already has a different redirect.", { exact: false })).toBeVisible();
    await expect(box).toBeInViewport({ ratio: 1 });
    await capture(page, "step-3-other", `${width}x${height}`);
  });
}
