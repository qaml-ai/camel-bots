import { mkdir } from "node:fs/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";

/**
 * Screenshots of the one-time "Updated camelBot plans" window (`chat/plans-window.tsx`) across desktop and mobile
 * viewports in English and Brazilian Portuguese.
 *
 * Run with: `SHOTS=1 SHOTS_DIR=/tmp/plans-modal npx playwright test e2e/plans-window-screenshots.spec.ts --project screenshots`
 */

const DIR = process.env.SHOTS_DIR ?? "/tmp/plans-modal-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const CASES = [
  { name: "plans-desktop-dark", width: 1280, height: 800, lang: "en", title: "Updated camelBot plans" },
  { name: "plans-mobile-dark", width: 375, height: 812, lang: "en", title: "Updated camelBot plans" },
  { name: "plans-desktop-pt-BR", width: 1280, height: 800, lang: "pt-BR", title: "Planos atualizados do camelBot" },
  { name: "plans-mobile-pt-BR", width: 375, height: 812, lang: "pt-BR", title: "Planos atualizados do camelBot" },
] as const;

async function openPlansModal(browser: Browser, width: number, height: number, lang: string) {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL,
    viewport: { width, height },
    colorScheme: "dark",
  });
  const page = await context.newPage();
  await page.clock.install({ time: "2026-12-02T12:00:00Z" });
  await page.clock.resume();
  await page.goto(`/?mock=seeded&fast&mockAnnouncement=plans&lang=${lang}`);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(() => {
    const element = document.querySelector('[role="dialog"]');
    return !!element && element.getAnimations().every((animation) => animation.playState !== "running");
  });
  return { context, page, dialog };
}

async function assertNoOverflow(page: Page) {
  const dialog = page.getByRole("dialog");
  const box = (await dialog.boundingBox())!;
  const viewport = page.viewportSize()!;
  if (viewport.width >= 1000) {
    expect(box.width).toBeGreaterThanOrEqual(540);
    expect(box.width).toBeLessThanOrEqual(562);
  }
  expect(box.x).toBeGreaterThanOrEqual(-0.5);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
  const metrics = await page.evaluate(() => {
    const el = document.querySelector('[role="dialog"]') as HTMLElement | null;
    return {
      docScrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      dialogScrollWidth: el?.scrollWidth ?? 0,
      dialogClientWidth: el?.clientWidth ?? 0,
    };
  });
  expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.innerWidth);
  expect(metrics.dialogScrollWidth).toBeLessThanOrEqual(metrics.dialogClientWidth);
}

test.beforeAll(async () => {
  await mkdir(DIR, { recursive: true });
});

for (const item of CASES) {
  test(`${item.name} (${item.width}x${item.height}, ${item.lang})`, async ({ browser }) => {
    test.setTimeout(60_000);
    const { context, page, dialog } = await openPlansModal(browser, item.width, item.height, item.lang);
    await expect(page.getByRole("dialog", { name: item.title })).toBeVisible();
    if (item.lang === "en") {
      await expect(dialog.getByText("Your existing bots keep running")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "See plans" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Got it" })).toBeVisible();
    } else {
      await expect(dialog.getByText("Seus bots atuais continuam funcionando")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Ver planos" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Entendi" })).toBeVisible();
    }
    await assertNoOverflow(page);
    await page.screenshot({ path: `${DIR}/${item.name}.png` });
    await context.close();
  });
}
