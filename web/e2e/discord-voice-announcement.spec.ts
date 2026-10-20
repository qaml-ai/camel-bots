import { expect, test, type Locator, type Page } from "@playwright/test";
import { VOICE_ANNOUNCEMENT } from "../../src/shared/announcements";
import { ANNOUNCEMENT_COPY } from "../src/lib/announcement";
import type { MockWindow } from "./mock-discord";

/**
 * The voice announcement above the chat's message box (lib/announcement.ts, chat/announcement-bar.tsx), for someone the
 * server says gets it (`?mockAnnouncement=voice`). One bar at a time: the LiveBar of the bot the chat is about wins.
 * Try it puts a message in the box without sending it; Try it or × closes it for good. What the page told the server
 * is in the mock's state (`announcement.actions`). The clock is set before the announcement's end (2026-11-10).
 */

/** Its words, as the app has them: the button's label may change. */
const copy = ANNOUNCEMENT_COPY[VOICE_ANNOUNCEMENT];
const bar = (page: Page) => page.getByRole("region", { name: copy.headline });
const liveBar = (page: Page, bot: string) => page.getByRole("status", { name: `@${bot} in Discord` });
const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const picker = (page: Page) => page.getByRole("button", { name: /Pick a bot to test/ });
const told = (page: Page) => page.evaluate(() => (JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}") as { announcement?: { actions: string[] } }).announcement?.actions ?? []);
const MOCHI_PROMPT = copy.prompt({ id: "bot_mochi", name: "mochi" });
/** `VOICE_BAR_SHOTS=<dir>`: screenshots there, sharp, once the bar's entrance and the box's glow are over. */
const shot = process.env.VOICE_BAR_SHOTS;
test.use({ deviceScaleFactor: shot ? 2 : 1 });
const snap = async (page: Page, file: string, part?: Locator) => {
  if (!shot) return;
  // Those that end (not the loading dots, which loop).
  await page.evaluate(() => Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => {}))));
  // A part: close around it, with a little of the page.
  const around = part ? (await part.boundingBox())! : null;
  await page.screenshot({ path: `${shot}/${file}.png`, ...(around ? { clip: { x: around.x - 8, y: around.y - 8, width: around.width + 16, height: around.height + 16 } } : {}) });
};

const open = async (page: Page, query = "&mockAnnouncement=voice", time = "2026-10-20T12:00:00Z") => {
  await page.clock.install({ time });
  await page.clock.resume();
  await page.goto(`/?mock=seeded&fast${query}`);
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};
/** The test channel shows mochi (live in #dice-tower, nothing unpublished: no LiveBar). */
const showMochi = async (page: Page) => {
  await picker(page).click();
  await page.getByRole("menuitem", { name: /mochi/ }).click();
};

test("LiveBar wins: penny's Publish bar shows and the announcement waits; on mochi, which has none, it shows", async ({ page }) => {
  await open(page);
  // The chat is about penny, never published: its bar is a must-do.
  await expect(liveBar(page, "penny")).toBeVisible();
  await expect(liveBar(page, "penny")).toContainText("isn't live yet");
  await expect(bar(page)).toHaveCount(0);
  await snap(page, "desktop-live-bar-wins");
  expect(await told(page)).toEqual([]);

  await showMochi(page);
  await expect(bar(page)).toBeVisible();
  await expect(page.getByRole("status", { name: /in Discord$/ })).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["shown"]);

  // Back on penny: its bar again, alone.
  await picker(page).click();
  await page.getByRole("menuitem", { name: /penny/ }).click();
  await expect(liveBar(page, "penny")).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
});

test("on the chat's bot: the bar between the chat and the box; Try it fills the box (not sent), focuses it, and closes it for good", async ({ page }) => {
  await open(page);
  await showMochi(page);
  await expect(bar(page)).toBeVisible();
  await expect(bar(page)).toContainText("New");
  await expect(bar(page)).toContainText(copy.line);
  // Right above the message box, under the chat.
  const area = (await bar(page).boundingBox())!;
  const field = (await box(page).boundingBox())!;
  expect(area.y + area.height).toBeLessThanOrEqual(field.y);
  expect(area.height).toBeLessThan(100);
  await snap(page, "desktop-about-bot");
  await snap(page, "desktop-1440-crop", bar(page));
  if (shot) {
    // A smaller laptop, the test channel beside the chat.
    await page.setViewportSize({ width: 1280, height: 800 });
    await snap(page, "desktop-1280-about-bot");
    await page.setViewportSize({ width: 1440, height: 900 });
  }

  // The keyboard's ring on Try it.
  const tryIt = bar(page).getByRole("button", { name: copy.button });
  await bar(page).getByRole("button", { name: "Dismiss" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(tryIt).toBeFocused();
  // Outside the button, with room: not hugging its words.
  await expect.poll(() => tryIt.evaluate((element) => `${getComputedStyle(element).outlineWidth} ${getComputedStyle(element).outlineOffset}`)).toBe("2px 2px");
  await snap(page, "desktop-try-it-focus", bar(page));

  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(MOCHI_PROMPT);
  await expect(box(page)).toBeFocused();
  // Only in the box: nothing was sent.
  await expect(page.getByRole("log").getByText("join our voice channel")).toHaveCount(0);
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", "ready");
  await snap(page, "desktop-after-try-it");
  await expect.poll(() => told(page)).toEqual(["shown", "tried"]);

  // Closed for good: not after a reload, nor on another bot.
  await page.goto("/?fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await showMochi(page);
  await expect(page.getByRole("button", { name: /Pick a bot to test/ })).toHaveAccessibleName(/mochi/);
  await expect(bar(page)).toHaveCount(0);
});

test("× closes it for good, after the page loads again too; from the keyboard the focus goes on to the box", async ({ page }) => {
  await open(page);
  await showMochi(page);
  const dismiss = bar(page).getByRole("button", { name: "Dismiss" });
  await bar(page).getByRole("button", { name: copy.button }).focus();
  await page.keyboard.press("Tab");
  await expect(dismiss).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue("");
  await expect.poll(() => told(page)).toEqual(["shown", "dismissed"]);

  // Again (the address without the mock's seeding, which would start over).
  await page.goto("/?fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await showMochi(page);
  await expect(bar(page)).toHaveCount(0);
});

test("a click on × closes it without taking the focus to the box", async ({ page }) => {
  await open(page);
  await showMochi(page);
  await bar(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(bar(page)).toHaveCount(0);
  await expect(box(page)).not.toBeFocused();
});

test("what the person typed stays: Try it puts its message after it, on a new line", async ({ page }) => {
  await open(page);
  await box(page).fill("@mochi make the dice bigger");
  await expect(bar(page)).toBeVisible();
  await bar(page).getByRole("button", { name: copy.button }).click();
  await expect(box(page)).toHaveValue(`@mochi make the dice bigger\n${MOCHI_PROMPT}`);
});

test("with no bot left in the chat, Try it asks for a new voice bot", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    for (const id of ["bot_mochi", "bot_quizzy"]) await api.deleteBot(id);
  });
  await page.goto("/?fast");
  await box(page).fill("@penny delete it");
  await box(page).press("Enter");
  await page.getByRole("button", { name: "Delete penny" }).click();
  await expect(page.getByText("Deleted penny.")).toBeVisible();
  await expect(bar(page)).toBeVisible();
  await snap(page, "desktop-no-bot");
  await bar(page).getByRole("button", { name: copy.button }).click();
  await expect(box(page)).toHaveValue(copy.prompt(null));
  await snap(page, "desktop-no-bot-after-try-it");
});

test("none for someone the server doesn't give it", async ({ page }) => {
  await open(page, "");
  await showMochi(page);
  await expect(page.getByRole("button", { name: /Pick a bot to test/ })).toHaveAccessibleName(/mochi/);
  await expect(bar(page)).toHaveCount(0);
});

test("none from 2026-11-10: it ends by itself", async ({ page }) => {
  await open(page, "&mockAnnouncement=voice", "2026-11-10T00:00:00Z");
  await showMochi(page);
  await expect(page.getByRole("button", { name: /Pick a bot to test/ })).toHaveAccessibleName(/mochi/);
  await expect(bar(page)).toHaveCount(0);
  expect(await told(page)).toEqual([]);
});
