import { mkdir, readFile } from "node:fs/promises";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { ART_END } from "../src/pages/discord/chat/dashboards-art-times";

/**
 * The dashboards window over the builder chat (chat/dashboards-window.tsx), into SHOTS_DIR, named so the set reads in
 * order (the app is dark only):
 * - dash-window-<nn>-<width>-<lang>.png: 1920, 1440 and 390 wide, in English, French and Japanese, the art at its last frame;
 * - dash-window-frames-<width>-<ms>.png: the window's frames every 75 ms, held with `&artT=`, at 1440 and 390,
 *   and all of them on one sheet (dash-window-frames-<width>-sheet.png);
 * - dash-window-still-<width>.png: with reduced motion, the last frame and nothing moving;
 * - dash-window-detail-<width>.png: the window alone at twice the pixels, to check its edges and small words, and with
 *   the keyboard's focus on the × and on Show me (-focus-close, -focus-button).
 * Run with `SHOTS=1 npx playwright test e2e/dashboards-window-screenshots.spec.ts --project screenshots`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/dash-ann-art/shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const SIZES = [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, { width: 390, height: 844 }] as const;
/** `DASH_LANGS=de,es` takes those instead, to look at the other languages. */
const LANGS = process.env.DASH_LANGS ? process.env.DASH_LANGS.split(",") : ["en", "fr", "ja"];
/** The chat with the window over it: the mock gives this account the dashboards announcement. */
const address = (lang: string, extra = "") => `/?mock=seeded&fast&mockAnnouncement=dashboards&lang=${lang}${extra}`;

/** Each look in a fresh browser context, so a window shown once is shown again. */
async function opened(browser: Browser, size: { width: number; height: number }, path: string, options: { reducedMotion?: "reduce"; scale?: number } = {}) {
  const context = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: size, deviceScaleFactor: options.scale ?? 1, colorScheme: "dark", reducedMotion: options.reducedMotion ?? "no-preference" });
  const page = await context.newPage();
  await page.goto(path);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => document.fonts.ready);
  // The window's own entrance (its fade and zoom, or the sheet's slide) is over.
  await page.waitForFunction(() => {
    const element = document.querySelector('[role="dialog"]');
    return !!element && element.getAnimations().every((animation) => animation.playState !== "running");
  });
  return { context, page, dialog };
}

/** The window fits the screen, and nothing runs off the page sideways. */
async function fits(page: Page) {
  const box = (await page.getByRole("dialog").boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

/**
 * The art's own rules: wide, each chat message is at most two lines, the message box's words fit, and the chart card
 * ends with the rows card (no dark gap under either); on a phone, the second row is whole above the fade.
 */
async function looks(page: Page, width: number, lang: string) {
  const art = page.locator(".dart");
  if (width >= 600) {
    // The message box's words are whole, and in English and Japanese each sentence of the body is one line.
    const [needs, has] = await art.locator(".dart-box > span").last().evaluate((words) => [words.scrollWidth, words.clientWidth]);
    expect(needs).toBeLessThanOrEqual(has!);
    if (lang === "en" || lang === "ja") {
      for (const sentence of await page.getByRole("dialog").locator("p > span.block").all()) expect((await sentence.boundingBox())!.height).toBeLessThan(30);
    }
    for (const words of await art.locator(".dart-words").all()) expect(await words.evaluate((element) => (element as HTMLElement).offsetHeight)).toBeLessThanOrEqual(45);
    const bottoms = await art.locator('[data-cue="table"] .dash-card, [data-cue="chart"] .dash-card').evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().bottom));
    expect(Math.abs(bottoms[0]! - bottoms[1]!)).toBeLessThan(1);
  } else {
    const fade = (await art.boundingBox())!;
    const second = (await art.locator('[data-cue="table"] tbody tr').nth(1).boundingBox())!;
    expect(second.y + second.height).toBeLessThanOrEqual(fade.y + fade.height - 32 + 0.5);
  }
}

test.beforeAll(async () => { await mkdir(DIR, { recursive: true }); });

SIZES.forEach((size, s) => LANGS.forEach((lang, l) => {
  const n = String(s * LANGS.length + l + 1).padStart(2, "0");
  test(`the window at ${size.width}, ${lang}`, async ({ browser }) => {
    test.setTimeout(60_000);
    const { context, page, dialog } = await opened(browser, size, address(lang));
    await expect(page.locator(".dart")).toHaveAttribute("data-art", "done");
    if (lang === "en") {
      await expect(page.getByRole("dialog", { name: "Your bots can have dashboards now" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Close" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Show me" })).toBeVisible();
    }
    await fits(page);
    await looks(page, size.width, lang);
    await page.screenshot({ path: `${DIR}/dash-window-${n}-${size.width}-${lang}.png` });
    await context.close();
  });
}));

for (const size of [SIZES[1], SIZES[2]]) {
  test(`the art's frames at ${size.width}`, async ({ browser }) => {
    test.setTimeout(180_000);
    const step = 75;
    const times = [...Array.from({ length: Math.floor(ART_END / step) + 1 }, (_, k) => k * step), ...(ART_END % step ? [ART_END] : [])];
    const files: string[] = [];
    const heights: number[] = [];
    for (const time of times) {
      const { context, page, dialog } = await opened(browser, size, address("en", `&artT=${time}`));
      await expect(page.locator(".dart")).toHaveAttribute("data-art", "frozen");
      const file = `${DIR}/dash-window-frames-${size.width}-${String(time).padStart(4, "0")}.png`;
      await dialog.screenshot({ path: file });
      files.push(file);
      heights.push((await dialog.boundingBox())!.height);
      await context.close();
    }
    // The window is as tall in every frame as when the art has played: nothing under the art moves.
    const played = await opened(browser, size, address("en"));
    await expect(played.page.locator(".dart")).toHaveAttribute("data-art", "done");
    const last = (await played.dialog.boundingBox())!.height;
    await played.context.close();
    expect(heights.map((height) => Math.round((height - last) * 2) / 2)).toEqual(heights.map(() => 0));
    // All of them on one sheet, in order, to read the motion at a glance.
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const sheet = await context.newPage();
    const across = size.width < 600 ? 7 : 5;
    const images = await Promise.all(files.map(async (file) => `data:image/png;base64,${(await readFile(file)).toString("base64")}`));
    await sheet.setContent(`<body style="margin:0;padding:12px;background:#000;color:#9ca3af;font:12px system-ui"><div style="display:grid;grid-template-columns:repeat(${across},1fr);gap:12px">${
      images.map((src, k) => `<figure style="margin:0"><img src="${src}" style="display:block;width:100%"><figcaption style="padding-top:4px">${times[k]} ms</figcaption></figure>`).join("")}</div></body>`);
    await sheet.screenshot({ path: `${DIR}/dash-window-frames-${size.width}-sheet.png`, fullPage: true });
    await context.close();
  });

  test(`reduced motion at ${size.width}: the last frame, still`, async ({ browser }) => {
    const { context, page } = await opened(browser, size, address("en"), { reducedMotion: "reduce" });
    await expect(page.locator(".dart")).toHaveAttribute("data-art", "still");
    expect(await page.locator(".dart").evaluate((art) => art.getAnimations({ subtree: true }).length)).toBe(0);
    await page.screenshot({ path: `${DIR}/dash-window-still-${size.width}.png` });
    await context.close();
  });

  test(`the window alone at twice the pixels, ${size.width}`, async ({ browser }) => {
    const { context, page, dialog } = await opened(browser, size, address("en"), { scale: 2 });
    await expect(page.locator(".dart")).toHaveAttribute("data-art", "done");
    await dialog.screenshot({ path: `${DIR}/dash-window-detail-${size.width}.png` });
    // The keyboard: the window holds the focus as it opens, then Tab reaches the × and Show me, each with its ring.
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await dialog.screenshot({ path: `${DIR}/dash-window-detail-${size.width}-focus-close.png` });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Show me" })).toBeFocused();
    await dialog.screenshot({ path: `${DIR}/dash-window-detail-${size.width}-focus-button.png` });
    await context.close();
  });
}
