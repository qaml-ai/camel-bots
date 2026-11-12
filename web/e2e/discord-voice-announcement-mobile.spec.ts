import { expect, test, type Locator, type Page } from "@playwright/test";
import { VOICE_ANNOUNCEMENT } from "../../src/shared/announcements";
import { ANNOUNCEMENT_COPY } from "../src/lib/announcement";
import type { MockWindow } from "./mock-discord";

/**
 * The voice announcement on a phone: compact over the message box (one short row, no sideways scroll), Try it and ×
 * in reach; Try it fills the box, and a tap on × doesn't take the focus to the box (no keyboard popping up).
 */

test.use({ viewport: { width: 375, height: 812 } });

/** Its words, as the app has them: the button's label may change. */
const copy = ANNOUNCEMENT_COPY[VOICE_ANNOUNCEMENT];
const bar = (page: Page) => page.getByRole("region", { name: copy.headline });
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
/**
 * Once the bar's way in (300 ms, sliding up 4 px) is over. It is visible from its first frame, so measured straight
 * after, it is still moving: the × was measured 133 to 167 ms in, and on a busy machine the next step comes later, with
 * the bar higher, so the taps 21.5 px around ×'s middle fell outside its 22 px reach.
 */
const settled = (page: Page) => bar(page).evaluate((element) => Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))));
/** `VOICE_BAR_SHOTS=<dir>`: screenshots there, once the box's glow is over. */
const shot = process.env.VOICE_BAR_SHOTS;
const snap = async (page: Page, file: string, part?: Locator) => {
  if (!shot) return;
  // Those that end (not the loading dots, which loop).
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  // A part: close around it, with a little of the page.
  const around = part ? (await part.boundingBox())! : null;
  await page.screenshot({ path: `${shot}/${file}.png`, ...(around ? { clip: { x: around.x - 8, y: around.y - 8, width: around.width + 16, height: around.height + 16 } } : {}) });
};

const open = async (page: Page) => {
  await page.clock.install({ time: "2026-10-20T12:00:00Z" });
  await page.clock.resume();
  await page.goto("/?mock=seeded&fast&mockAnnouncement=voice");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};

test("phone: penny's LiveBar wins; on mochi the bar is one short row over the box, and Try it fills the box", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("status", { name: "@penny in Discord" })).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await snap(page, "phone-live-bar-wins");

  await box(page).fill("@mochi ");
  await expect(bar(page)).toBeVisible();
  await settled(page);
  await noSideScroll(page);
  const area = (await bar(page).boundingBox())!;
  const field = (await box(page).boundingBox())!;
  expect(area.height).toBeLessThanOrEqual(60);
  expect(area.y + area.height).toBeLessThanOrEqual(field.y);
  // The line under the headline is for screen readers here.
  await expect(bar(page).getByText(copy.line)).toBeAttached();
  const tryIt = bar(page).getByRole("button", { name: copy.button });
  const dismiss = bar(page).getByRole("button", { name: "Dismiss" });
  await expect(tryIt).toBeInViewport();
  await expect(dismiss).toBeInViewport();
  expect((await tryIt.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  // × looks 32 px but takes taps 44 px square, clear of Try it.
  const x = (await dismiss.boundingBox())!;
  expect([x.width, x.height]).toEqual([32, 32]);
  const reach = await page.evaluate(({ left, top, size }) => {
    const center = { x: left + size / 2, y: top + size / 2 };
    const hits = [[-21.5, 0], [21.5, 0], [0, -21.5], [0, 21.5], [-21.5, -21.5], [21.5, 21.5]].map(([dx, dy]) => document.elementFromPoint(center.x + dx, center.y + dy)?.closest("button")?.getAttribute("aria-label") ?? null);
    const beside = document.elementFromPoint(center.x - 26, center.y)?.closest("button")?.getAttribute("aria-label") ?? null;
    return { hits, beside };
  }, { left: x.x, top: x.y, size: x.width });
  expect(reach.hits).toEqual(Array(6).fill("Dismiss"));
  expect(reach.beside).not.toBe("Dismiss");
  await box(page).blur();
  await snap(page, "phone-about-bot");
  await snap(page, "phone-crop", bar(page));

  // With a keyboard (a tablet's, say): the ring, with room around it.
  await dismiss.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(tryIt).toBeFocused();
  await snap(page, "phone-try-it-focus");

  await tryIt.tap();
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(copy.prompt({ id: "bot_mochi", name: "mochi" }));
  await noSideScroll(page);
  await snap(page, "phone-after-try-it");
});

test("phone: a tap on × closes it without opening the keyboard", async ({ page }) => {
  await open(page);
  await box(page).fill("@mochi ");
  await box(page).blur();
  await bar(page).getByRole("button", { name: "Dismiss" }).tap();
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).not.toBeFocused();
});

test("phone: with no bot left, the bar asks for a new voice bot", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    for (const id of ["bot_mochi", "bot_quizzy"]) await api.deleteBot(id);
  });
  await page.goto("/?fast");
  await box(page).fill("@penny delete it");
  await page.getByRole("button", { name: "Send" }).tap();
  await page.getByRole("button", { name: "Delete penny" }).tap();
  await expect(page.getByText("Deleted penny.")).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await noSideScroll(page);
  await snap(page, "phone-no-bot");
  await bar(page).getByRole("button", { name: copy.button }).tap();
  await expect(box(page)).toHaveValue(copy.prompt(null));
});
