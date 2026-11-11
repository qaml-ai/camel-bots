import { expect, test, type Page } from "@playwright/test";

/** On a phone, Settings is a list and each section has a way back to it. */

test.use({ viewport: { width: 390, height: 844 } });

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const settings = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const list = (page: Page) => settings(page).getByRole("navigation", { name: "Settings", exact: true });
// The shared section also has a screen-reader heading; the phone's visible title comes first, in its header.
const title = (page: Page, name: string) => settings(page).getByRole("heading", { level: 1, name, exact: true }).first();
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

async function openSettings(page: Page) {
  await rail(page).getByRole("button", { name: "Rowan: your account" }).tap();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).tap();
  await expect(title(page, "Settings")).toBeVisible();
}

test("phone: the menu opens the Settings list with balances and the current language", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=1240");
  await openSettings(page);
  await expect(page).toHaveURL(/\/settings$/);
  await expect(rail(page)).toHaveCount(0);
  await expect(settings(page).getByRole("button", { name: "Close settings" })).toBeInViewport();
  await expect(list(page).getByRole("link")).toHaveText([
    "My account", /Credits and usage\s*1,240/, "Server settings", "Notifications", /Language\s*English/, /^Get help in our Discord/, "Privacy", "Terms",
  ]);
  await expect(list(page).getByRole("link", { name: /^Credits and usage 1,240/ })).toBeVisible();
  await expect(list(page).getByRole("link", { name: "Language English", exact: true })).toBeVisible();
  await expect(list(page).getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(list(page).getByRole("link", { name: /^Get help in our Discord/ })).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect(list(page).getByRole("link", { name: /^Get help in our Discord/ })).toHaveAttribute("target", "_blank");
});

test("phone: without paid credits the list only has My account, Notifications and Language", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast");
  await expect(title(page, "Settings")).toBeVisible();
  await expect(list(page).getByRole("link")).toHaveText([
    "My account", "Server settings", "Notifications", /Language\s*English/, /^Get help in our Discord/, "Privacy", "Terms",
  ]);
  await expect(list(page).getByRole("link", { name: /Credits and usage/ })).toHaveCount(0);
});

for (const [name, section] of [["My account", "account"], ["Credits and usage", "credits"], ["Notifications", "notifications"], ["Language", "language"]]) {
  test(`phone: ${name} opens from the list and Back to settings returns to it`, async ({ page }) => {
    await page.goto("/settings?mock=seeded&fast&mockCredits=1240");
    await list(page).getByRole("link", { name: new RegExp(`^${name}`) }).tap();
    await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
    await expect(title(page, name)).toBeVisible();
    await expect(list(page)).toHaveCount(0);
    const back = settings(page).getByRole("button", { name: "Back to settings", exact: true });
    await expect(back).toBeInViewport();
    await back.tap();
    await expect(page).toHaveURL(/\/settings(?:\?|$)/);
    await expect(title(page, "Settings")).toBeVisible();
    await expect(list(page).getByRole("link", { name: "My account", exact: true })).toBeVisible();
  });
}

test("phone: Close settings from the list returns to the bot it was opened from", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await openSettings(page);
  await list(page).getByRole("link", { name: "Notifications", exact: true }).tap();
  await expect(title(page, "Notifications")).toBeVisible();
  await settings(page).getByRole("button", { name: "Back to settings", exact: true }).tap();
  await expect(title(page, "Settings")).toBeVisible();
  await settings(page).getByRole("button", { name: "Close settings", exact: true }).tap();
  await expect(settings(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/bots\/bot_mochi(?:\?|$)/);
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
  await expect(rail(page)).toBeVisible();
});

for (const [email, row] of [["discord", "Email rowan@example.com"], ["none", "Email Add email"]]) {
  test(`phone: My account's ${email === "none" ? "Add email" : "email"} row opens Your email`, async ({ page }) => {
    await page.goto(`/settings?mock=seeded&fast&mockEmail=${email}`);
    await list(page).getByRole("link", { name: "My account", exact: true }).tap();
    await expect(title(page, "My account")).toBeVisible();
    // The desktop card's button must not be a second visible way to open it on a phone.
    await expect(settings(page).getByRole("button", { name: "Change", exact: true })).toHaveCount(0);
    await expect(settings(page).getByRole("button", { name: "Add email", exact: true })).toHaveCount(0);
    const button = settings(page).getByRole("button", { name: row, exact: true });
    await button.tap();
    const yours = page.getByRole("dialog", { name: "Your email" });
    await expect(yours).toBeVisible();
    if (email === "none") await expect(yours.getByRole("textbox", { name: "Email address" })).toBeFocused();
    else await expect(yours.getByText("We'll reply to rowan@example.com")).toBeVisible();
    await yours.getByRole("button", { name: "Done", exact: true }).tap();
    await expect(yours).toBeHidden();
    await expect(button).toBeFocused();
    await expect(title(page, "My account")).toBeVisible();
  });
}

test("phone: Settings and every section fit at 390px without horizontal scroll", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast&mockCredits=1240");
  await expect(title(page, "Settings")).toBeVisible();
  await noSideScroll(page);
  for (const name of ["My account", "Credits and usage", "Notifications", "Language"]) {
    await list(page).getByRole("link", { name: new RegExp(`^${name}`) }).tap();
    await expect(title(page, name)).toBeVisible();
    if (name === "Credits and usage") await expect(settings(page).getByRole("button", { name: "Buy credits" }).first()).toBeVisible();
    await noSideScroll(page);
    await settings(page).getByRole("button", { name: "Back to settings", exact: true }).tap();
    await expect(title(page, "Settings")).toBeVisible();
    await noSideScroll(page);
  }
});
