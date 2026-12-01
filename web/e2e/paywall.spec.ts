import { expect, test, type Page } from "@playwright/test";

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const dialog = (page: Page) => page.getByRole("dialog");
const open = async (page: Page, query: string) => {
  await page.goto(`/?mock=seeded&fast&mockCredits=0${query}`);
  await expect(box(page)).toBeVisible();
};
const mochi = async (page: Page) => {
  await page.getByRole("button", { name: /Pick a bot to test/ }).click();
  await page.getByRole("menuitem", { name: /mochi/ }).click();
};

test("Buy credits opens Plus and Pro plans, with Top-up credits on the second tab", async ({ page }) => {
  await open(page, "");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Buy credits", "Credits and usage", "Settings", "Sign out"]);
  await page.getByRole("menuitem", { name: "Buy credits", exact: true }).click();
  await expect(dialog(page).getByRole("heading", { name: "Plans & credits" })).toBeVisible();
  await expect(dialog(page).getByRole("article")).toHaveCount(2);
  await expect(dialog(page).getByRole("article").first()).toContainText("$9.99");
  await expect(dialog(page).getByRole("article").nth(1)).toContainText("$19.99");
  await expect(dialog(page).getByRole("button", { name: "Get Plus", exact: true })).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Get Pro", exact: true })).toBeVisible();
  await dialog(page).getByRole("tab", { name: "Top-up credits", exact: true }).click();
  await expect(dialog(page).getByRole("article")).toHaveCount(3);
  for (const label of ["Buy $4.99", "Buy $9.99", "Buy $24.99"]) {
    await expect(dialog(page).getByRole("button", { name: label, exact: true })).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Rowan: your account" })).toBeFocused();
});

test("a refused send opens it once; after that the failed message offers it", async ({ page }) => {
  await open(page, "&mockOutOfAi");
  await box(page).fill("@mochi add a command");
  await box(page).press("Enter");
  await expect(dialog(page).getByRole("heading", { name: "You're out of free AI for today" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(box(page)).toBeFocused();
  await expect(page.getByText("Didn't send.").first()).toBeVisible();
  await box(page).fill("@mochi add another command");
  await box(page).press("Enter");
  await expect(page.getByText("Didn't send.")).toHaveCount(2);
  await expect(dialog(page)).toHaveCount(0);
  await page.locator("p").filter({ hasText: "Didn't send." }).first().getByRole("button", { name: "Get more AI" }).click();
  await expect(dialog(page).getByRole("heading", { name: "You're out of free AI for today" })).toBeVisible();
});

test("the low bar at 85% dismisses for the day; the out bar at 100% stays", async ({ page }) => {
  await open(page, "&mockBudget=0.85");
  await mochi(page);
  const low = page.getByRole("status").filter({ hasText: /About \d+ messages? of today's free AI left\./ });
  await expect(low).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await low.getByRole("button", { name: "Dismiss" }).click();
  await expect(low).toHaveCount(0);
  await page.reload();
  await mochi(page);
  await expect(low).toHaveCount(0);
  await open(page, "&mockBudget=1");
  await mochi(page);
  const out = page.getByRole("status").filter({ hasText: "You're out of free AI for today." });
  await expect(out).toBeVisible();
  await expect(out.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
  await out.getByRole("button", { name: "Get more AI" }).click();
  await expect(dialog(page).getByRole("heading", { name: "You're out of free AI for today" })).toBeVisible();
});

test("the rail gift opens the free credits page, and copying the invite says Copied", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as unknown as { copiedInvite: string }).copiedInvite = text; } } });
  });
  await open(page, "&mockReferrals=on&mockRewards=on");
  await page.getByRole("link", { name: "Get free credits", exact: true }).click();
  await expect(page).toHaveURL(/\/free-credits/);
  const invite = page.getByRole("region", { name: "Invite a friend", exact: true });
  await invite.getByRole("button", { name: "Copy invite" }).click();
  await expect(invite.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copiedInvite?: string }).copiedInvite)).toContain("https://bots.camelai.com/r/MOCK2345");
});

test("the paywall's invite box links to every way to earn", async ({ page }) => {
  await page.clock.install({ time: "2026-11-15T12:00:00Z" });
  await page.clock.resume();
  await open(page, "&mockReferrals=on&mockRewards=on&mockAnnouncement=invite");
  await mochi(page);
  await page.getByRole("button", { name: "Get my link" }).click();
  await dialog(page).getByRole("link", { name: "All the ways to earn" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Get free credits" })).toBeVisible();
});

test("credits running low: a bar with Buy credits, a DM for next time, and × for the day", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=120&mockUsage=low");
  await mochi(page);
  const low = page.getByRole("status").filter({ hasText: "Your credits are running low. At this pace, they run out in about 2h." });
  await expect(low).toBeVisible();
  await low.getByRole("button", { name: "DM me next time" }).click();
  await expect(low).toContainText("We'll DM you.");
  await low.getByRole("button", { name: "Buy credits" }).click();
  await expect(dialog(page).getByRole("heading", { name: "Plans & credits" })).toBeVisible();
  await page.keyboard.press("Escape");
  await low.getByRole("button", { name: "Dismiss" }).click();
  await expect(low).toHaveCount(0);
  await page.reload();
  await mochi(page);
  await expect(box(page)).toBeVisible();
  await expect(low).toHaveCount(0);
});

test("camel-builder's free AI nearly used, with credits held: it says the credits take over", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=1590&mockUsage=nearly");
  await mochi(page);
  const bar = page.getByRole("status").filter({ hasText: "12 of camel-builder's free AI left today. Then it uses your credits." });
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("button", { name: "Buy credits" })).toHaveCount(0);
  await bar.getByRole("button", { name: "Dismiss" }).click();
  await expect(bar).toHaveCount(0);
});

test("a person with credits sees no usage bar", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=500&mockBudget=1");
  await mochi(page);
  await expect(page.getByRole("status").filter({ hasText: /free AI for today|today's free AI/ })).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
});

test("the invite announcement opens the invite and stays closed", async ({ page }) => {
  await page.clock.install({ time: "2026-11-15T12:00:00Z" });
  await page.clock.resume();
  await open(page, "&mockReferrals=on&mockAnnouncement=invite");
  await mochi(page);
  await page.getByRole("button", { name: "Get my link" }).click();
  await expect(dialog(page).getByRole("region", { name: "Get 25 free credits", exact: true }).getByRole("button", { name: "Copy invite" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Get my link" })).toHaveCount(0);
});

test("a purchase landing says so in the dialog and sends the refused message; Enter while it opens does nothing", async ({ page, context }) => {
  await context.route("https://discord.com/**", (route) => route.abort());
  await open(page, "&mockOutOfAi&mockBuyArrives&mockReferrals=on");
  await box(page).fill("@mochi add a command");
  await box(page).press("Enter");
  await expect(dialog(page).getByRole("heading", { name: "You're out of free AI for today" })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog(page).getByRole("button", { name: "Copied" })).toHaveCount(0);
  await dialog(page).getByRole("tab", { name: "Top-up credits", exact: true }).click();
  const tab = context.waitForEvent("page");
  await dialog(page).getByRole("button", { name: "Buy $4.99", exact: true }).click();
  await (await tab).close();
  await expect(dialog(page).getByRole("status")).toContainText("Finish in Discord's tab.");
  await expect(dialog(page).getByRole("heading", { name: "Your credits are here" })).toBeVisible({ timeout: 8_000 });
  await expect(dialog(page)).toContainText("You have 500 credits now.");
  await dialog(page).getByRole("button", { name: "Send my message" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByText("Didn't send.")).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("buying stays focused on a phone with free credits tucked into the footer", async ({ page }) => {
    await open(page, "&mockOutOfAi&mockReferrals=on");
    await box(page).fill("@mochi add a command");
    await box(page).press("Enter");
    const buying = dialog(page).getByRole("region", { name: "Buy credits", exact: true });
    const footerLink = dialog(page).getByRole("link", { name: "See ways to earn", exact: true });
    await expect(buying).toBeVisible();
    await expect(footerLink).toBeVisible();
    expect((await buying.boundingBox())!.y).toBeLessThan((await footerLink.boundingBox())!.y);
    await expect(dialog(page).getByRole("region", { name: "Get 25 free credits", exact: true })).toHaveCount(0);
    await expect(dialog(page)).not.toContainText("phone");
    await expect(dialog(page)).not.toContainText("computer");
  });
});
