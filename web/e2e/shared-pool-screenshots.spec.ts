import { mkdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";

/** SHOTS=1 npx playwright test --project=screenshots e2e/shared-pool-screenshots.spec.ts */
const dir = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/-Users-illiana-Projects-camel-discord-bots--claude-worktrees-credit-stockpiling-audit-a010fd/4b823ebd-5502-4af7-b533-15ca2067b26c/scratchpad/design/built";
test.skip(!process.env.SHOTS, "set SHOTS=1 to capture the approved shared-pool moments");
const moments = ["moment1", "moment2", "moment3", "moment4", "no-credits", "out"];
for (const moment of moments) for (const width of [1280, 375]) {
  test(`${moment}: rail and ${width === 375 ? "sheet" : "card"} at ${width}`, async ({ page }) => {
    await mkdir(dir, { recursive: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
    await page.goto(`/?mock=pool&fast&mockUsage=${moment}`);
    const bolt = page.locator('[data-slot="bots-bolt"]');
    await expect(bolt).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
    for (const pill of await rail.locator('[data-slot="reset-pill"]').all()) {
      const box = (await pill.boundingBox())!, bounds = (await rail.boundingBox())!;
      expect(box.height).toBe(20);
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
    if (width === 375) await bolt.click(); else await bolt.hover();
    await expect(page.locator('[data-slot="bots-usage-card"]')).toBeVisible();
    if (width === 375) {
      const card = page.locator('[data-slot="bots-usage-card"]');
      const seeAll = await card.getByRole("link", { name: "See every bot ›" }).boundingBox();
      expect(seeAll!.height).toBeGreaterThanOrEqual(44);
      if (moment === "moment1") {
        const buy = await card.getByRole("button", { name: "Buy credits" }).boundingBox();
        expect(buy!.height).toBeGreaterThanOrEqual(44);
      }
    }
    await expect(page.getByText("Shared by all 5 bots", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: `${dir}/${width === 375 ? "tap" : "hover"}-${width}-${moment}.png`, animations: "disabled" });
    if (width === 1280) {
      // A real pointer leaves through the gap: one jump skips the tooltip's grace area and the card stays open.
      await page.mouse.move(900, 800, { steps: 12 });
      await expect(page.locator('[data-slot="bots-usage-card"]')).toBeHidden();
      await page.screenshot({ path: `${dir}/rail-1280-${moment}.png`, animations: "disabled" });
    }
  });
}
for (const moment of moments) {
  test(`${moment}: Credits Today, account menu and bot page`, async ({ page }) => {
    await mkdir(dir, { recursive: true });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 1280, height: 900 });
    const query = `mock=pool&fast&mockUsage=${moment}`;
    await page.goto(`/?${query}&settings=credits`);
    const today = page.getByRole("region", { name: "AI today", exact: true });
    await expect(today.getByRole("button", { name: /Your bots/ })).toHaveAttribute("aria-expanded", "true");
    const middle = await today.locator('[data-slot="usage-middle"]').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
    expect(new Set(middle).size).toBe(1);
    await expect(today).toContainText("Resets in");
    await expect(today).not.toContainText("Free AI refills in");
    await expect(today).not.toContainText("Free AI back in");
    if (["moment1", "moment2", "no-credits"].includes(moment)) await expect(today).toContainText("All free");
    await today.screenshot({ path: `${dir}/credits-today-${moment}.png`, animations: "disabled" });
    await page.goto(`/bots/bot_mochi?${query}`);
    await expect(page.getByText("AI today", { exact: true })).toBeVisible();
    if (["moment4", "out"].includes(moment)) {
      const out = page.getByText("Out of credits. No AI replies.", { exact: true });
      await expect(out).toHaveCount(2); // Status line and the tile's first line below its number.
      for (const line of await out.all()) await expect(line).toHaveClass(/text-dc-red-soft/);
      await expect(page.getByText("Free AI back in 5h", { exact: true })).toHaveCount(1);
    }
    await page.screenshot({ path: `${dir}/bot-page-${moment}.png`, animations: "disabled" });
    await page.getByRole("button", { name: /: your account$/ }).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByText("Your bots", { exact: true })).toBeVisible();
    await menu.screenshot({ path: `${dir}/account-menu-${moment}.png`, animations: "disabled" });
    await page.goto(`/?${query}`);
    await page.getByRole("combobox", { name: "Message camel-builder" }).fill("@mochi ");
    const builderUsed: Record<string, number> = { moment1: 6, moment2: 29, moment3: 38, moment4: 51, "no-credits": 29, out: 51 };
    const channel = page.getByRole("region", { name: "mochi's test channel" });
    await expect(channel.getByText(`AI today: ${builderUsed[moment]} of 60 credits`, { exact: true })).toBeVisible();
  });
}
