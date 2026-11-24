import { expect, test, type Page } from "@playwright/test";
import { pasteSecret, sampleToken } from "./in-discord-helpers";

const calls = (page: Page) => page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.setAppClientSecret ?? 0);

test("set up the dashboard in Discord, then finish later", { tag: "@smoke" }, async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/bots/bot_juniper?mock=activity&mockActivity=todo&fast&tab=dashboard");
  const region = page.getByRole("region", { name: "Dashboard" });
  await expect(region.locator(":scope > :first-child")).toContainText("juniper's link");
  await expect(region.locator(":scope > :nth-child(2)")).toHaveAttribute("data-testid", "in-discord");
  await region.getByRole("button", { name: "Set it up" }).click();
  const dialog = page.getByRole("dialog", { name: "Put juniper's dashboard inside Discord" });
  const next = dialog.getByRole("button", { name: "Next" });
  await expect(dialog.getByText("Step 1 of 4")).toBeVisible();
  await dialog.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect(next).toHaveClass(/blurple/);
  await expect(dialog.getByRole("link", { name: "Open URL Mappings" })).toHaveClass(/blurple/);
  await expect(dialog.locator(".prog i").first()).toHaveClass("cur");
  await next.click();
  await expect(dialog.locator(".prog i").first()).toHaveClass("pass");
  await dialog.getByRole("button", { name: "Check now" }).click();
  await expect(dialog.getByText("Activities are on for Juniper.")).toBeVisible();
  await next.click();
  const field = dialog.getByLabel("Juniper's Client Secret", { exact: true });
  await pasteSecret(field, "1300000000000000099");
  await expect(dialog.getByRole("alert")).toContainText("That's Juniper's Client ID");
  await expect(field).toHaveAttribute("type", "text");
  expect(await calls(page)).toBe(0);
  await pasteSecret(field, sampleToken);
  await expect(dialog.getByRole("alert")).toContainText("That's Juniper's bot token");
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveValue(""); // a bot token isn't kept, even in the box
  await pasteSecret(field, "short");
  await expect(dialog.getByRole("alert")).toContainText("That doesn't look like a Client Secret.");
  expect(await calls(page)).toBe(0);
  await pasteSecret(field, "wrong-example-value");
  await expect(dialog.getByRole("alert")).toContainText("Discord didn't accept that secret.");
  await pasteSecret(field, "offline-example-value");
  await expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(field).toHaveValue("offline-example-value");
  await field.fill("accepted-example-value");
  await field.press("Enter");
  await expect(dialog.getByText("Juniper's Client Secret is saved. Discord accepted it.")).toBeVisible();
  await expect(dialog.locator(".pk-cred .pin")).toHaveCount(0);
  await expect(dialog.locator(".pk-cred .mk.ok")).toHaveCount(1);
  await expect(dialog.locator(".lines > li").nth(1).locator(".mk.ok")).toHaveCount(1);
  await expect(dialog.getByText("Discord has the redirect.")).toBeVisible();
  await next.click();
  await expect(dialog.getByText("Cozy Corner · 12 members")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000001");
  await dialog.getByRole("button", { name: "Finish later" }).click();
  await expect(region.getByRole("button", { name: "Continue setup" })).toBeVisible();
  await expect(region).toContainText("3 of 4 done. Next, open it once in Discord.");
});

test("returning to the OAuth2 step checks the redirect for an already saved secret", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("camelbots.inDiscord.mapping.1300000000000000099", "1"));
  await page.goto("/bots/bot_juniper?mock=activity&mockActivity=secret&fast&setup=discord");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Step 2 of 4")).toBeVisible();
  await dialog.getByRole("button", { name: "Next" }).click();
  await expect(dialog.getByText("camelBots already has Juniper's Client Secret.")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(dialog.getByText("Discord has the redirect.")).toBeVisible();
});

test("the setup link resumes at the missing step and an observed launch completes the dashboard", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("camelbots.inDiscord.mapping.1300000000000000099", "1"));
  await page.goto("/bots/bot_juniper?mock=activity&mockActivity=some&mockActivitySeen=soon&fast&tab=settings&setup=discord");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Step 4 of 4")).toBeVisible();
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.locator("button:focus-visible")).toHaveAccessibleName(/^(Back|Close)$/);
  await expect(page).not.toHaveURL(/setup=discord/);
  await expect(dialog.getByRole("heading", { name: "It works" })).toBeVisible({ timeout: 12_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  const card = page.getByTestId("in-discord");
  await expect(card.getByRole("heading", { name: "juniper's dashboard opens inside Discord" })).toBeVisible();
  await card.getByRole("button", { name: "Setup details" }).click();
  await expect(dialog).toBeFocused();
  await dialog.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(dialog.getByLabel("Juniper's Client Secret", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("shared setup links land on the Dashboard and the builder action settles the card", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=activity&fast&setup=discord");
  const card = page.getByTestId("in-discord");
  await expect(page.getByRole("tab", { name: "Dashboard" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(card.getByRole("link", { name: "Try it in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000002/920000000000000002");
  await card.getByRole("button", { name: "Add an Open button" }).click();
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toHaveValue('@mochi Make mochi post an "Open dashboard" button that opens its dashboard inside Discord.');
  await page.goBack();
  await expect(card.getByText("On camelBot. Nothing to set up.")).toBeVisible();
});

test("turning off a secret used by the dashboard requires confirmation", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=activity&mockActivity=done&tab=settings&fast");
  const off = page.getByRole("tabpanel").getByRole("button", { name: "Turn off", exact: true });
  await off.click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Turning this off also stops juniper's dashboard opening in Discord.");
  await confirm.getByRole("button", { name: "Keep it" }).click();
  // Kept: the focus is back on the button that asked.
  await expect(off).toBeFocused();
  expect(await calls(page)).toBe(0);
  await off.click();
  await confirm.getByRole("button", { name: "Turn off", exact: true }).click();
  // Off: the row that opens its steps in a window is back.
  await expect(page.getByRole("tabpanel").getByRole("button", { name: "Add to Discord in one screen", exact: true })).toBeVisible();
  expect(await calls(page)).toBe(1);
});
