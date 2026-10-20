import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/**
 * The voice announcement on a phone: compact over the message box (one short row, no sideways scroll), Try it and ×
 * in reach; Try it fills the box, and a tap on × doesn't take the focus to the box (no keyboard popping up).
 */

test.use({ viewport: { width: 375, height: 812 } });

const bar = (page: Page) => page.getByRole("region", { name: "Your bots can talk in voice chat now" });
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
/** `VOICE_BAR_SHOTS=<dir>`: screenshots there, once the box's glow is over. */
const shot = process.env.VOICE_BAR_SHOTS;
const snap = async (page: Page, file: string) => {
  if (!shot) return;
  // Those that end (not the loading dots, which loop).
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  await page.screenshot({ path: `${shot}/${file}.png` });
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
  await noSideScroll(page);
  const area = (await bar(page).boundingBox())!;
  const field = (await box(page).boundingBox())!;
  expect(area.height).toBeLessThanOrEqual(60);
  expect(area.y + area.height).toBeLessThanOrEqual(field.y);
  // The line under the headline is for screen readers here.
  await expect(bar(page).getByText("They join your voice channel, listen, and answer out loud in a voice you pick.")).toBeAttached();
  const tryIt = bar(page).getByRole("button", { name: "Try it" });
  const dismiss = bar(page).getByRole("button", { name: "Dismiss" });
  await expect(tryIt).toBeInViewport();
  await expect(dismiss).toBeInViewport();
  expect((await tryIt.boundingBox())!.height).toBeGreaterThanOrEqual(32);
  await box(page).blur();
  await snap(page, "phone-about-bot");

  // With a keyboard (a tablet's, say): the ring, with room around it.
  await dismiss.focus();
  await page.keyboard.press("Shift+Tab");
  await expect(tryIt).toBeFocused();
  await snap(page, "phone-try-it-focus");

  await tryIt.tap();
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue("Make @mochi join our voice channel when we use /join, and talk out loud.");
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
  await bar(page).getByRole("button", { name: "Try it" }).tap();
  await expect(box(page)).toHaveValue("Make me a voice chat bot that joins our voice channel when we use /join, and answers out loud when someone says its name.");
});
