import { expect, test, type Page } from "@playwright/test";

/** The create flow's step 2: the two choices, the scene preview, and "See every difference". */

const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const stage = (page: Page) => page.getByRole("img", { name: /, with / });
const cards = (page: Page) => page.getByRole("radiogroup", { name: "How your bot appears in Discord" });
const scroller = (page: Page) => page.locator("main footer").locator("..");

/** Seeded mode has mochi, quizzy and penny, so a trivia bot is "brainy", and its own app "Brainy". */
async function toStep2(page: Page, beforeContinue?: () => Promise<void>) {
  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await beforeContinue?.();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Your bot, your Discord app" })).toBeVisible();
}

/**
 * Step 2 on the page's clock, stopped before the preview starts, so only runFor moves the scenes. install() leaves the
 * clock following real time, which step 1 needs (the mock answers after a timeout, and Continue waits out its settling
 * time). Left running, the seconds a busy machine takes between the test's steps would add to the scenes' time. It
 * stops a minute ahead of the page's clock; the jump there fires each timer due by then once. Timers set after the stop
 * wait for runFor too: step 2's Back and Continue stay aria-disabled until 400 ms of it.
 */
async function toStep2OnClock(page: Page) {
  await page.clock.install();
  await toStep2(page, async () => page.clock.pauseAt((await page.evaluate(() => Date.now())) + 60_000));
}

/** A real click on a card's text: the card is the radio's label. */
const pickCard = (page: Page, title: "Camel's app" | "Your own app") => cards(page).getByText(title, { exact: true }).click();
const progressLine = (page: Page, name: string) => tab(page, name).locator("[data-slot=scene-progress]");

/*
 * The scenes' lengths for brainy (lib/scene-tour.ts), each with a 350 ms crossfade after it: Commands 5.79 s, Chatting
 * 7.2 s, Profile 4.85 s, DMs 6.01 s. So the tour shows Chatting from 5.79 s, Profile from 12.99 s and DMs from 17.84 s,
 * and rests on Commands from 23.85 s.
 */
test("the preview plays the four scenes once, rests on Commands, and a clicked tab plays its scene", async ({ page }) => {
  await toStep2OnClock(page);
  // The pointer stays off the preview, so the tour doesn't hold.
  await page.mouse.move(5, 895);
  const carousel = page.locator("[data-mode]");
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "tour");
  await expect(stage(page)).toHaveAccessibleName("Commands, with your own app");
  // Four lines a card, who can add it last.
  await expect(cards(page).getByRole("radio")).toHaveCount(1);
  await expect(cards(page)).toContainText("Anyone with its link can add it");

  await page.clock.runFor(7000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toHaveAccessibleName("Chatting, with your own app");

  // Picking the other card switches the window to it, keeping the scene.
  await pickCard(page, "Your own app");
  await expect(stage(page)).toHaveAccessibleName("Chatting, with your own app");
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await expect(cards(page).getByRole("radio", { name: /^Camel's app/ })).toHaveCount(0);
  await page.mouse.move(5, 895);

  await page.clock.runFor(8000);
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await page.clock.runFor(5000);
  await expect(tab(page, "DMs")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "tour");

  await page.clock.runFor(10_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");
  await expect(stage(page)).toContainText("its own name and picture");
  await expect(progressLine(page, "Commands")).toHaveAttribute("style", /scaleX\(1\)/);
  // Once is enough: it stays.
  await page.clock.runFor(30_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");

  // Clicking the tab it rests on plays that scene again, once.
  await tab(page, "Commands").click();
  await expect(carousel).toHaveAttribute("data-mode", "one");
  await page.clock.runFor(1000);
  await expect(progressLine(page, "Commands")).not.toHaveAttribute("style", /scaleX\(1\)/);
  await page.clock.runFor(10_000);
  await expect(carousel).toHaveAttribute("data-mode", "rest");

  await tab(page, "Profile").click();
  await expect(carousel).toHaveAttribute("data-mode", "one");
  await page.clock.runFor(2000);
  await expect(stage(page)).toContainText("its profile everywhere");
  await page.clock.runFor(10_000);
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");
});

test("clicking the scene that's playing on the tour plays it again from its start", async ({ page }) => {
  await toStep2OnClock(page);
  await page.mouse.move(5, 895);
  await page.clock.runFor(4000);
  await tab(page, "Commands").click();
  await page.mouse.move(5, 895);
  await expect(page.locator("[data-mode]")).toHaveAttribute("data-mode", "one");
  // From its start again: 1 s in, the reply (at 2 s) hasn't come yet, though it had before the click.
  await page.clock.runFor(1000);
  await expect(stage(page)).not.toContainText("its own name and picture");
  await page.clock.runFor(10_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-mode]")).toHaveAttribute("data-mode", "rest");
});

test("pointing at the preview, or focusing it, holds the tour on its scene; each lets go on its own", async ({ page }) => {
  await toStep2OnClock(page);
  await page.mouse.move(5, 895);
  await stage(page).hover();
  await page.clock.runFor(20_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(progressLine(page, "Commands")).toHaveAttribute("style", /scaleX\(1\)/);
  await page.mouse.move(5, 895);
  await page.clock.runFor(1000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");

  // Focus holds too, and the pointer leaving doesn't end it.
  await tab(page, "Chatting").focus();
  await stage(page).hover();
  await page.mouse.move(5, 895);
  await page.clock.runFor(20_000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await page.getByRole("heading", { level: 1 }).focus();
  await page.clock.runFor(1000);
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
});

test("reduced motion: no autoplay, each tab shows its last frame, and the arrow keys move between tabs", async ({ page }) => {
  // The clock keeps running here: nothing plays with reduced motion, and the arrow keys move focus on a timeout.
  await page.clock.install();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await toStep2(page);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toContainText("its own name and picture");
  await page.clock.runFor(30_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await tab(page, "Chatting").click();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Profile")).toBeFocused();
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await pickCard(page, "Your own app");
  await expect(stage(page)).toHaveAccessibleName("Profile, with your own app");
  await expect(stage(page)).toContainText("its profile everywhere");
  await expect(stage(page)).toContainText("Made with camelAI · bots.camelai.com");
  await expect(stage(page)).toContainText("🎯 Playing trivia");
  await tab(page, "Profile").press("End");
  await expect(stage(page)).toContainText("straight to Brainy");
  // Never two previews at once.
  await expect(stage(page)).toHaveCount(1);
});

test("the own app requirement has no shared-app choice or comparison escape", async ({ page }) => {
  await toStep2(page);
  await expect(cards(page).getByRole("radio")).toHaveCount(1);
  await expect(cards(page).getByRole("radio", { name: /^Your own app/ })).toBeChecked();
  await expect(page.getByRole("button", { name: "See every difference" })).toHaveCount(0);
  await expect(page.getByText(/New bots need a Discord application you own/)).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Use Camel's app instead" })).toHaveCount(0);
});

for (const [width, height] of [
  [1440, 900],
  [1280, 720],
]) {
  test(`${width}×${height}: the cards on the left with Back and Continue under them, the preview on the right, no scrolling`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await toStep2(page);
    const left = (await cards(page).boundingBox())!;
    const right = (await page.getByRole("tablist", { name: "What changes" }).boundingBox())!;
    expect(right.x).toBeGreaterThan(left.x + left.width);
    expect(Math.abs(right.y - left.y)).toBeLessThan(24);
    const next = (await page.getByRole("button", { name: "Continue" }).boundingBox())!;
    expect(next.x + next.width).toBeLessThanOrEqual(left.x + left.width + 1);
    expect(next.y).toBeGreaterThan(left.y + left.height);
    await expect(page.locator("main footer")).toBeHidden();
    expect(await scroller(page).evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true);
  });
}

test("narrower than 1100 px: the cards first, then the preview, then Back and Continue", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await toStep2(page);
  const top = (await cards(page).boundingBox())!;
  const preview = (await stage(page).boundingBox())!;
  expect(preview.y).toBeGreaterThan(top.y + top.height);
  await expect(page.locator("main footer")).toBeVisible();
  const next = (await page.getByRole("button", { name: "Continue" }).boundingBox())!;
  expect(next.y).toBeGreaterThan(preview.y + preview.height);
});
