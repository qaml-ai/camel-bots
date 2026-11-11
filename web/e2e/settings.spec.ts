import { expect, test, type Page } from "@playwright/test";

/** Account settings open as a modal over the page they came from, with one history entry for all the desktop sections. */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
// The rail as drawn: under Settings it's still there, though hidden from screen readers (so not found by its role).
const railBehind = (page: Page) => page.locator('nav[aria-label="camel-builder and your bots"]');
const avatar = (page: Page) => rail(page).getByRole("button", { name: "Rowan: your account" });
const settings = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const sidebar = (page: Page) => settings(page).getByRole("navigation", { name: "Settings", exact: true });
const title = (page: Page, name: string) => settings(page).getByRole("heading", { level: 1, name, exact: true });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

async function openSettings(page: Page) {
  await avatar(page).click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

test("Settings opens from the account menu on My account, a modal over the page", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await openSettings(page);
  await expect(page).toHaveURL(/\/settings$/);
  await expect(settings(page)).toHaveAttribute("aria-modal", "true");
  await expect(settings(page)).toBeFocused();
  await expect(railBehind(page)).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await expect(title(page, "My account")).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: "My account", exact: true })).toHaveAttribute("aria-current", "page");
  const account = settings(page).getByRole("region", { name: "Your Discord account" });
  await expect(account).toContainText("Rowan");
  await expect(account).toContainText("Your name and picture come from Discord.");
  await expect(account).toContainText("rowan@example.com");
});

for (const paid of [false, true]) {
  test(`the sidebar has the account sections ${paid ? "with" : "without"} paid credits`, async ({ page }) => {
    await page.goto(`/settings?mock=seeded&fast${paid ? "&mockCredits=1240" : ""}`);
    await expect(sidebar(page).getByRole("link")).toHaveText([
      "My account", ...(paid ? ["Credits and usage"] : []), "Server settings", "Notifications", "Language", /^Get help in our Discord/, "Privacy", "Terms",
    ]);
    await expect(sidebar(page).getByRole("button", { name: "Sign out" })).toBeVisible();
    for (const [name, section] of [["My account", "account"], ["Notifications", "notifications"], ["Language", "language"], ...(paid ? [["Credits and usage", "credits"]] : [])]) {
      await expect(sidebar(page).getByRole("link", { name, exact: true })).toHaveAttribute("href", `/settings/${section}`);
    }
  });
}

test("each sidebar section updates its heading and aria-current", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast&mockCredits=1240");
  for (const [name, section] of [["Notifications", "notifications"], ["Language", "language"], ["Credits and usage", "credits"], ["My account", "account"]]) {
    await sidebar(page).getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/settings/${section}$`));
    await expect(title(page, name)).toBeVisible();
    await expect(sidebar(page).getByRole("link", { name, exact: true })).toHaveAttribute("aria-current", "page");
    for (const other of ["My account", "Credits and usage", "Notifications", "Language"].filter(other => other !== name)) {
      await expect(sidebar(page).getByRole("link", { name: other, exact: true })).not.toHaveAttribute("aria-current", "page");
    }
  }
});

test("switching section keeps the page: no second opening animation, no focus jump", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await openSettings(page);
  // A mark on the dialog's element: still there after /settings → /settings/notifications → /settings/language only if
  // React kept the same element (one search param for all of Settings).
  await settings(page).evaluate((element) => { element.dataset.probe = "kept"; });
  for (const name of ["Notifications", "Language"]) {
    await sidebar(page).getByRole("link", { name, exact: true }).click();
    await expect(title(page, name)).toBeVisible();
    await expect(settings(page)).toHaveAttribute("data-probe", "kept");
  }
});

test("Back leaves Settings after switching sections", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await openSettings(page);
  await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(title(page, "Notifications")).toBeVisible();
  await sidebar(page).getByRole("link", { name: "Language", exact: true }).click();
  await expect(title(page, "Language")).toBeVisible();
  // Section links replace: one Back returns to the bot, without visiting earlier settings.
  await page.goBack();
  await expect(page).toHaveURL(/\/bots\/bot_mochi(?:\?|$)/);
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
});

for (const close of ["Escape", "Close settings"]) {
  test(`${close} returns to the bot Settings was opened from`, async ({ page }) => {
    await page.goto("/bots/bot_quizzy?mock=seeded&fast");
    await openSettings(page);
    await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
    await expect(title(page, "Notifications")).toBeVisible();
    // The bot's page stays under it.
    await expect(page.locator("h1").filter({ hasText: /^quizzy$/ })).toBeVisible();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await settings(page).getByRole("button", { name: close }).click();
    await expect(settings(page)).toHaveCount(0);
    await expect(page).toHaveURL(/\/bots\/bot_quizzy(?:\?|$)/);
    await expect(page.getByRole("heading", { level: 1, name: "quizzy", exact: true })).toBeVisible();
    await expect(rail(page)).toBeVisible();
    // Back on the avatar its menu opened it from.
    await expect(avatar(page)).toBeFocused();
  });

  test(`${close} goes home when a Settings section was the first page loaded`, async ({ page }) => {
    await page.goto("/settings/language?mock=seeded&fast");
    await expect(title(page, "Language")).toBeVisible();
    if (close === "Escape") await page.keyboard.press("Escape");
    else await settings(page).getByRole("button", { name: close }).click();
    await expect(page).toHaveURL(/\/$/);
    await expect(settings(page)).toHaveCount(0);
    await expect(rail(page)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "camel-builder", exact: true })).toBeVisible();
    // Home took Settings' place: Back leaves, without opening Settings again.
    await page.goBack();
    await expect(page).not.toHaveURL(/\/settings/);
    await expect(settings(page)).toHaveCount(0);
  });
}

test("a click beside the modal closes it, back to the page under it", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  await openSettings(page);
  // Right of the 1120px panel, at 1440.
  await page.mouse.click(1400, 450);
  await expect(settings(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/bots\/bot_quizzy(?:\?|$)/);
  await expect(page.getByRole("heading", { level: 1, name: "quizzy", exact: true })).toBeVisible();
});

test("a reload keeps Settings over the page it was opened from", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  await openSettings(page);
  await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(title(page, "Notifications")).toBeVisible();
  await page.reload();
  await expect(page).toHaveURL(/\/settings\/notifications$/);
  await expect(title(page, "Notifications")).toBeVisible();
  await expect(page.locator("h1").filter({ hasText: /^quizzy$/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(/\/bots\/bot_quizzy(?:\?|$)/);
});

test("Tab stays in Settings while it's open", async ({ page }) => {
  await page.goto("/settings/notifications?mock=seeded&fast");
  await expect(title(page, "Notifications")).toBeVisible();
  // More stops than Settings has: past its last, Tab comes back to its first.
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press("Tab");
    expect(await settings(page).evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }
});

test("the old /credits address redirects to Credits and usage with its search kept", async ({ page }) => {
  await page.goto("/credits?mock=seeded&fast&mockCredits=1240&from=old-link");
  await expect(page).toHaveURL(/\/settings\/credits\?/);
  expect(new URL(page.url()).searchParams.get("mock")).toBe("seeded");
  expect(new URL(page.url()).searchParams.has("fast")).toBe(true);
  expect(new URL(page.url()).searchParams.get("mockCredits")).toBe("1240");
  expect(new URL(page.url()).searchParams.get("from")).toBe("old-link");
  await expect(title(page, "Credits and usage")).toBeVisible();
  await expect(settings(page).getByRole("heading", { name: "Your credits", exact: true })).toBeVisible();
  // Over camel-builder, the rail under it.
  await expect(railBehind(page)).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
});

test("an unknown section redirects to Settings", async ({ page }) => {
  await page.goto("/settings/not-a-section?mock=seeded&fast");
  await expect(page).toHaveURL(/\/settings\?/);
  await expect(title(page, "My account")).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: "My account", exact: true })).toHaveAttribute("aria-current", "page");
});

const notifications = ["Tell me when a bot has a problem", "Tips for getting my bots used", "Free credit updates"];
for (const name of notifications) {
  test(`${name} saves on its own and keeps its place after leaving the section`, async ({ page }) => {
    await page.goto("/?mock=seeded&fast&mockReferrals=on");
    await openSettings(page);
    await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
    const toggle = settings(page).getByRole("switch", { name, exact: true });
    await expect(toggle).toBeChecked();
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toBeEnabled();
    for (const other of notifications.filter(other => other !== name)) {
      await expect(settings(page).getByRole("switch", { name: other, exact: true })).toBeChecked();
    }
    // What the server sent back is what shows: away to another section and back (the mock keeps it until a reload).
    await sidebar(page).getByRole("link", { name: "Language", exact: true }).click();
    await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeEnabled();
  });
}

test("notification switches are disabled while a change saves", async ({ page }) => {
  const now = new Date();
  await page.clock.install({ time: now });
  await page.goto("/settings/notifications?mock=seeded&fast&mockReferrals=on");
  const notices = settings(page).getByRole("switch", { name: notifications[0], exact: true });
  await expect(notices).toBeChecked();
  await expect(notices).toHaveAccessibleDescription("A DM from camelBot, and an email to rowan@example.com.");
  await expect(settings(page).getByRole("switch", { name: notifications[1], exact: true })).toHaveAccessibleDescription("A DM from camelBot when a bot gets its first user, or if nobody has tried it yet.");
  await expect(settings(page).getByRole("switch", { name: notifications[2], exact: true })).toBeChecked();
  // Hold the mock's 30ms save so the disabled state can be checked without a race.
  await page.clock.pauseAt(new Date(now.getTime() + 60_000));
  await notices.press("Space");
  // Let the UI render "saving" without completing the save itself.
  await page.clock.runFor(5);
  for (const name of notifications) await expect(settings(page).getByRole("switch", { name, exact: true })).toBeDisabled();
  await page.clock.runFor(100);
  await expect(notices).not.toBeChecked();
  for (const name of notifications) await expect(settings(page).getByRole("switch", { name, exact: true })).toBeEnabled();
});

test("Language lists each language in its own words and choosing one changes the app", async ({ page }) => {
  await page.goto("/settings/language?mock=seeded&fast");
  const languages = settings(page).getByRole("radiogroup", { name: "Select a language" });
  await expect(languages.getByRole("radio")).toHaveCount(7);
  await expect(languages.getByRole("radio", { name: "English", exact: true })).toBeChecked();
  // The region's own name will be translated too, so keep the radio by its native language name.
  const spanish = page.getByRole("radio", { name: /^Español/ });
  await expect(spanish).toHaveAccessibleName("Español Spanish");
  // The native input is visually hidden; the keyboard selects it through its accessible role.
  await spanish.focus();
  await spanish.press("Space");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(page).toHaveURL(/lang=es/);
  await expect(spanish).toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem("camel-bots:locale"))).toBe("es");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
  await expect(page.getByRole("radio", { name: /^Español/ })).toBeChecked();
});

test("Credits and usage in the account menu opens Settings' credits section", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=1240&mockReferrals=on&mockRewards=on&mockOps=team");
  await rail(page).getByRole("button", { name: "Rowan: your account" }).click();
  const menu = page.getByRole("menu");
  // Today's free AI and what they hold, in place of the old "Credits: 1,240" line.
  await expect(menu.getByRole("group", { name: "Free AI today" })).toContainText("camel-builder");
  await expect(menu.getByText("1,240", { exact: true })).toBeVisible();
  await expect(menu).toContainText("Shared by camel-builder and your bots. Used only after their free AI runs out.");
  await expect(menu.getByRole("menuitem")).toHaveText(["Buy credits", "Credits and usage", "Get free credits", "Settings", "Team dashboard", "Sign out"]);
  await menu.getByRole("menuitem", { name: "Credits and usage", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/credits$/);
  await expect(title(page, "Credits and usage")).toBeVisible();
  await expect(sidebar(page).getByRole("link", { name: "Credits and usage", exact: true })).toHaveAttribute("aria-current", "page");
});

test("Credits and usage: Your bots opens to each bot's use, plus the low-credits DM switch", async ({ page }) => {
  await page.goto("/settings/credits?mock=pool&fast&mockUsage=moment3");
  const today = settings(page).getByRole("region", { name: "AI today", exact: true });
  const bots = today.getByRole("button", { name: /Your bots/ });
  const builder = today.getByRole("button", { name: /camel-builder/ });
  await expect(bots).toHaveAttribute("aria-expanded", "true");
  await expect(bots).toContainText("0 of 45 left.");
  await expect(today).toContainText("39 free, then 52 from your credits.");
  await builder.click();
  await expect(builder).toHaveAttribute("aria-expanded", "true");
  await expect(bots).toHaveAttribute("aria-expanded", "false");
  // The same setting as Notifications' Credits running low: off until turned on.
  const dm = settings(page).getByRole("switch", { name: "DM me when my credits run low" });
  await expect(dm).not.toBeChecked();
  await dm.click();
  await expect(dm).toBeChecked();
  await sidebar(page).getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(settings(page).getByRole("switch", { name: "Credits running low" })).toBeChecked();
});

test("Buy credits in Credits and usage opens the paywall inside Settings", async ({ page }) => {
  await page.goto("/settings/credits?mock=seeded&fast&mockCredits=1240");
  const buy = settings(page).getByRole("button", { name: "Buy credits", exact: true }).first();
  await buy.click();
  const paywall = page.getByRole("dialog", { name: "Get more AI" });
  await expect(paywall).toBeVisible();
  await expect(paywall.getByRole("link", { name: "Buy 500 credits", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(paywall).toBeHidden();
  await expect(title(page, "Credits and usage")).toBeVisible();
  await expect(buy).toBeFocused();
});

test("Settings links to help in the camelAI Discord in a new tab", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast");
  const help = sidebar(page).getByRole("link", { name: /^Get help in our Discord/ });
  await expect(help).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect(help).toHaveAttribute("target", "_blank");
});

test("Settings' Privacy and Terms links each open the existing policy in a new tab", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast");
  for (const [name, href] of [["Privacy", "https://camelai.com/bot/privacy"], ["Terms", "https://camelai.com/bot/terms"]]) {
    const link = sidebar(page).getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("target", "_blank");
  }
});

test("Sign out in the sidebar returns focus to Sign in with Discord", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast");
  await sidebar(page).getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeFocused();
});

test("Settings and each section have no horizontal scroll", async ({ page }) => {
  await page.goto("/settings?mock=seeded&fast&mockCredits=1240");
  await expect(title(page, "My account")).toBeVisible();
  await noSideScroll(page);
  for (const name of ["Credits and usage", "Notifications", "Language", "My account"]) {
    await sidebar(page).getByRole("link", { name, exact: true }).click();
    await expect(title(page, name)).toBeVisible();
    if (name === "Credits and usage") await expect(settings(page).getByRole("button", { name: "Buy credits" }).first()).toBeVisible();
    await noSideScroll(page);
  }
});
