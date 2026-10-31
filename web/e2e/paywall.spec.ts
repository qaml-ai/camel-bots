import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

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

test("Buy credits opens two cards with a link for each product", async ({ page }) => {
  await open(page, "");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await page.getByRole("menuitem", { name: "Buy credits", exact: true }).click();
  await expect(dialog(page).getByRole("heading", { name: "Get more AI" })).toBeVisible();
  await expect(dialog(page).getByRole("article")).toHaveCount(2);
  const store = "https://discord.com/application-directory/1000000000000000001/store";
  for (const [name, sku] of [["Buy 500 credits", "501"], ["Get Plus", "504"], ["1,000 credits for $9.99", "502"], ["2,500 credits for $24.99", "503"]]) {
    const link = dialog(page).getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", `${store}/1000000000000000${sku}`);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noreferrer");
  }
  await expect(dialog(page)).toContainText("You'll pay in Discord's store, in a new tab. Discord shows your final price and any tax first.");
  expect(await page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.buyLink ?? 0)).toBe(0);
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
  const low = page.getByRole("status").filter({ hasText: "About 3 messages of today's free AI left." });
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

test("the rail gift puts the invite first and copying it says Copied", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { (window as unknown as { copiedInvite: string }).copiedInvite = text; } } });
  });
  await open(page, "&mockReferrals=on");
  await page.getByRole("button", { name: "Get 500 free credits", exact: true }).click();
  const invite = dialog(page).getByRole("region", { name: "Get 500 free credits", exact: true });
  const buying = dialog(page).getByRole("region", { name: "Buy credits", exact: true });
  await expect(invite).toBeVisible();
  await expect(buying).toBeVisible();
  expect((await invite.boundingBox())!.y).toBeLessThan((await buying.boundingBox())!.y);
  await invite.getByRole("button", { name: "Copy invite" }).click();
  await expect(invite.getByRole("button", { name: "Copied" })).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { copiedInvite?: string }).copiedInvite)).toContain("https://bots.camelai.com/r/MOCK2345");
});

test("a person with credits sees no usage bar", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockCredits=500&mockBudget=1");
  await mochi(page);
  await expect(page.getByRole("status").filter({ hasText: /free AI for today|today's free AI/ })).toHaveCount(0);
  await expect(dialog(page)).toHaveCount(0);
});

test("the invite announcement opens the invite and stays closed", async ({ page }) => {
  await open(page, "&mockReferrals=on&mockAnnouncement=invite");
  await mochi(page);
  await page.getByRole("button", { name: "Get my link" }).click();
  await expect(dialog(page).getByRole("region", { name: "Get 500 free credits", exact: true }).getByRole("button", { name: "Copy invite" })).toBeVisible();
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
  const tab = context.waitForEvent("page");
  await dialog(page).getByRole("link", { name: "Buy 500 credits", exact: true }).click();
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
  const dm = "https://discord.com/channels/@me/1000000000000000009";
  const store = "https://discord.com/application-directory/1000000000000000001/store";
  const names = ["Buy 500 credits", "Get Plus", "1,000 credits for $9.99", "2,500 credits for $24.99"];
  // On a phone the Discord app takes the tap and this page stays: the click still reaches the page, without leaving it.
  const appTakesDmLinks = (page: Page) => page.addInitScript(() => {
    document.addEventListener("click", (event) => {
      if ((event.target as Element).closest?.("a[href*='/channels/@me/']")) event.preventDefault();
    }, true);
  });
  const calls = (page: Page) => page.evaluate(() => (window as unknown as { mockBuyDm: string[] }).mockBuyDm);
  const out = async (page: Page, query = "") => {
    await open(page, `&mockOutOfAi${query}`);
    await box(page).fill("@mochi add a command");
    await box(page).press("Enter");
    await expect(dialog(page).getByRole("link", { name: "Buy 500 credits", exact: true })).toHaveAttribute("href", dm);
  };

  test("buying comes first, as on a computer, with nothing saying it can't be done there", async ({ page }) => {
    await open(page, "&mockOutOfAi&mockReferrals=on");
    await box(page).fill("@mochi add a command");
    await box(page).press("Enter");
    const invite = dialog(page).getByRole("region", { name: "Get 500 free credits", exact: true });
    const buying = dialog(page).getByRole("region", { name: "Buy credits", exact: true });
    await expect(buying).toBeVisible();
    expect((await buying.boundingBox())!.y).toBeLessThan((await invite.boundingBox())!.y);
    await expect(dialog(page)).not.toContainText("phone");
    await expect(dialog(page)).not.toContainText("computer");
  });

  test("product links open the prefetched DM and a tap sends that product without waiting to navigate", async ({ page }) => {
    await appTakesDmLinks(page);
    await out(page);
    for (const name of names) {
      const link = dialog(page).getByRole("link", { name, exact: true });
      await expect(link).toHaveAttribute("href", dm);
      await expect(link).not.toHaveAttribute("target");
      await expect(link).not.toHaveAttribute("rel");
    }
    await expect(dialog(page)).toContainText("camelBot sends you a buy button in Discord. Discord shows your final price and any tax first.");
    expect(await calls(page)).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { mockCalls: Record<string, number> }).mockCalls.buyLink)).toBe(1);
    await dialog(page).getByRole("link", { name: "Buy 500 credits", exact: true }).click({ noWaitAfter: true });
    await expect.poll(() => calls(page)).toEqual(["pack500"]);
    await expect(dialog(page).getByRole("status")).toHaveText("Finish in Discord. Your credits show up here a few seconds after you pay.");
  });

  test("a More packs tap sends its product and its credits arrive once", async ({ page }) => {
    await appTakesDmLinks(page);
    await out(page, "&mockBuyArrives");
    await dialog(page).getByRole("link", { name: "1,000 credits for $9.99", exact: true }).click({ noWaitAfter: true });
    await expect.poll(() => calls(page)).toEqual(["pack1000"]);
    await expect(dialog(page).getByRole("heading", { name: "Your credits are here" })).toBeVisible({ timeout: 8_000 });
    await expect(dialog(page)).toContainText("You have 1,000 credits now.");
  });

  test("closed DMs show a store fallback and all later buy links use the store", async ({ page, context }) => {
    await appTakesDmLinks(page);
    await out(page, "&mockDmClosed");
    await page.evaluate(() => {
      const { api } = window as unknown as MockWindow;
      const paywallEvent = api.paywallEvent;
      const buys: string[] = [];
      (window as unknown as { trackedBuys: string[] }).trackedBuys = buys;
      api.paywallEvent = body => {
        if (body.action === "buy" && body.product) buys.push(body.product);
        return paywallEvent(body);
      };
    });
    await dialog(page).getByRole("link", { name: "Get Plus", exact: true }).click({ noWaitAfter: true });
    const alert = dialog(page).getByRole("alert");
    await expect(alert).toContainText("camelBot couldn't message you.");
    const fallback = alert.getByRole("link", { name: "Buy in Discord's store", exact: true });
    await expect(fallback).toHaveAttribute("href", `${store}/1000000000000000504`);
    await expect(fallback).toHaveAttribute("target", "_blank");
    await expect(fallback).toHaveAttribute("rel", "noreferrer");
    await expect(dialog(page).getByRole("status")).toHaveCount(0);
    for (const [index, name] of names.entries()) {
      const sku = ["501", "504", "502", "503"][index];
      const link = dialog(page).getByRole("link", { name, exact: true });
      await expect(link).toHaveAttribute("href", `${store}/1000000000000000${sku}`);
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noreferrer");
    }
    await expect(dialog(page)).toContainText("You'll pay in Discord's store, in a new tab.");
    const tab = context.waitForEvent("page");
    await fallback.click();
    await (await tab).close();
    expect(await calls(page)).toEqual(["plan"]);
    expect(await page.evaluate(() => (window as unknown as { trackedBuys: string[] }).trackedBuys)).toEqual(["plan", "plan"]);
    await expect(dialog(page).getByRole("status")).toHaveCount(0);
  });
});
