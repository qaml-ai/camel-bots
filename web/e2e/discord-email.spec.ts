import { expect, test, type Page } from "@playwright/test";

/**
 * Asking for an email (src/api/user-email.ts): a small card for someone we have none for (`?mockEmail=discord|link`),
 * which confirms it with Discord (signing in again, back to the same page) or opens the email dialog, and closes for
 * good. The dialog is in the account menu too: Discord's email, a typed one confirmed by a link, and unsubscribing.
 */

const banner = (page: Page) => page.getByRole("complementary", { name: "Email notices" });
const account = (page: Page) => page.getByRole("button", { name: "Rowan: your account" });

test("signed in before the email scope: confirm with Discord comes back to the same page; closing hides it", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockEmail=discord");
  await expect(banner(page)).toContainText("Get notified when your bot needs attention: confirm your email");
  let asked = "";
  await page.route("**/auth/discord**", async (route) => {
    asked = route.request().url();
    await route.fulfill({ status: 200, contentType: "text/html", body: "<p>Discord</p>" });
  });
  await banner(page).getByRole("button", { name: "Confirm with Discord" }).click();
  await expect.poll(() => asked).toContain("/auth/discord?next=");
  expect(decodeURIComponent(new URL(asked).searchParams.get("next")!)).toMatch(/^\/bots\/bot_mochi\?/);

  await page.goto("/?mock=seeded&fast&mockEmail=discord");
  await banner(page).getByRole("button", { name: "Close" }).click();
  await expect(banner(page)).toBeHidden();
});

test("not while making a bot, and not for someone with an email", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockEmail=discord");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test("Discord gave no verified email: add one, confirmed by a link", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockEmail=link");
  await expect(banner(page)).toContainText("Get notified when your bot needs attention: add your email");
  await banner(page).getByRole("button", { name: "Add email" }).click();
  const dialog = page.getByRole("dialog", { name: "Email" });
  await expect(dialog.getByRole("button", { name: "Use my Discord email" })).toBeVisible();
  await dialog.getByLabel("Or type one").fill("rowan@localhost");
  await dialog.getByRole("button", { name: "Send link" }).click();
  await expect(page.getByText("That doesn't look like an email address.")).toBeVisible();
  await dialog.getByLabel("Or type one").fill("rowan@example.org");
  await dialog.getByRole("button", { name: "Send link" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Check your inbox: we sent a link to rowan@example.org. It works for 24 hours.");
});

test("the account menu's Email: the address, and unsubscribing from all email", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await account(page).click();
  await expect(page.getByRole("menuitem", { name: /^Email/ })).toContainText("rowan@example.com");
  await page.getByRole("menuitem", { name: /^Email/ }).click();
  const dialog = page.getByRole("dialog", { name: "Email" });
  await expect(dialog).toContainText("We email rowan@example.com when one of your bots needs attention.");
  // Discord's email already: no button for it.
  await expect(dialog.getByRole("button", { name: "Use my Discord email" })).toHaveCount(0);
  const on = dialog.getByRole("switch");
  await expect(on).toBeChecked();
  await on.click();
  await expect(on).not.toBeChecked();
  await dialog.getByRole("button", { name: "Done" }).click();
  await account(page).click();
  await expect(page.getByRole("menuitem", { name: /^Email/ })).toContainText("rowan@example.com (unsubscribed)");
  await expect(page.getByRole("menuitemcheckbox")).toContainText("A DM from camel");
});
