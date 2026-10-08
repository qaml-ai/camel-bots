import { expect, test, type Page } from "@playwright/test";

/** The create flow's step 2 (?ui=discord): the two choices, the scene preview, and "See every difference". */

const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const stage = (page: Page) => page.getByRole("img", { name: /, with / });
const cards = (page: Page) => page.getByRole("radiogroup", { name: "How your bot appears in Discord" });
const scroller = (page: Page) => page.locator("main footer").locator("..");

/** Seeded mode has mochi, quizzy and penny, so a trivia bot is "brainy", and its own app "Brainy". */
async function toStep2(page: Page) {
  await page.goto("/new?ui=discord&mock=seeded&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
}

test("the preview plays the four scenes once, rests on Commands, and a clicked tab plays its scene", async ({ page }) => {
  await page.clock.install();
  await toStep2(page);
  // The pointer stays off the preview, so the tour doesn't hold.
  await page.mouse.move(5, 895);
  const carousel = page.locator("[data-mode]");
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "tour");
  await expect(stage(page)).toHaveAccessibleName("Commands, with Camel's app");

  await page.clock.runFor(7000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toHaveAccessibleName("Chatting, with Camel's app");

  // Picking the other card switches the window to it, keeping the scene.
  await cards(page).getByRole("radio", { name: /^Your own app/ }).check({ force: true });
  await expect(stage(page)).toHaveAccessibleName("Chatting, with your own app");
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await cards(page).getByRole("radio", { name: /^Camel's app/ }).check({ force: true });

  await page.clock.runFor(60_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");
  await expect(stage(page)).toContainText("camel replies");
  await expect(tab(page, "Commands").locator("[data-slot=scene-progress]")).toHaveAttribute("style", /scaleX\(1\)/);
  // Once is enough: it stays.
  await page.clock.runFor(30_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");

  await tab(page, "Profile").click();
  await expect(carousel).toHaveAttribute("data-mode", "one");
  await page.clock.runFor(2000);
  await expect(stage(page)).toContainText("the same for every Camel bot");
  await page.clock.runFor(10_000);
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");
});

test("pointing at the preview holds the tour on its scene", async ({ page }) => {
  await page.clock.install();
  await toStep2(page);
  await page.mouse.move(5, 895);
  await stage(page).hover();
  await page.clock.runFor(20_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(tab(page, "Commands").locator("[data-slot=scene-progress]")).toHaveAttribute("style", /scaleX\(1\)/);
  await page.mouse.move(5, 895);
  await page.clock.runFor(1000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
});

test("reduced motion: no autoplay, each tab shows its last frame, and the arrow keys move between tabs", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await toStep2(page);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toContainText("camel replies");
  await expect(stage(page)).toContainText("/brainy trivia");
  await page.waitForTimeout(2500);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");

  await tab(page, "Chatting").click();
  await expect(stage(page)).toContainText("starts with its name");
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Profile")).toBeFocused();
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toContainText("the same for every Camel bot");

  await cards(page).getByRole("radio", { name: /^Your own app/ }).check({ force: true });
  await expect(stage(page)).toHaveAccessibleName("Profile, with your own app");
  await expect(stage(page)).toContainText("its own profile");
  await expect(stage(page)).toContainText("🎯 Playing trivia");
  await tab(page, "Profile").press("End");
  await expect(stage(page)).toContainText("straight to Brainy");
  // Never two previews at once.
  await expect(stage(page)).toHaveCount(1);
});

test("See every difference: the four that matter, then the rest, with sticky headers; choosing picks it", async ({ page }) => {
  await toStep2(page);
  await page.getByRole("button", { name: "See every difference" }).click();
  const dialog = page.getByRole("dialog", { name: "Camel's app or your own?" });
  const rows = dialog.getByRole("heading", { level: 3 });
  await expect(rows).toHaveText(["Who replies", "Slash commands", "Talking to it", "Setup and upkeep"]);
  await expect(dialog.getByRole("region", { name: "Slash commands" })).toContainText("/brainy trivia");
  await expect(dialog.getByRole("region", { name: "Slash commands" })).toContainText("/trivia");
  await expect(dialog.getByRole("button", { name: "Use Camel's app" })).toHaveAttribute("aria-current", "true");

  await dialog.getByRole("button", { name: "More differences (4)" }).click();
  await expect(rows).toHaveText(["Who replies", "Slash commands", "Talking to it", "Setup and upkeep", "Its profile", "Direct messages", "Adding it to a server", "Sharing a server with other Camel bots"]);
  const head = dialog.locator("[data-slot=compare-head]");
  const before = (await head.boundingBox())!;
  await head.evaluate((element) => element.parentElement!.scrollTo(0, 10_000));
  await expect(dialog.getByRole("button", { name: "Use your own app" })).toBeInViewport();
  const after = (await head.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThan(1);
  await expect(head).toBeInViewport();

  await dialog.getByRole("button", { name: "Use your own app" }).click();
  await expect(dialog).toBeHidden();
  await expect(cards(page).getByRole("radio", { name: /^Your own app/ })).toBeChecked();
  await expect(page.getByRole("navigation", { name: "Steps" })).toContainText("Step 2 of 4");
  await expect(stage(page)).toHaveAccessibleName(/with your own app/);

  await page.getByRole("button", { name: "See every difference" }).click();
  await expect(dialog.getByRole("button", { name: "Use your own app" })).toHaveAttribute("aria-current", "true");
  await expect(rows).toHaveCount(4);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(cards(page).getByRole("radio", { name: /^Your own app/ })).toBeChecked();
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
  const compare = (await page.getByRole("button", { name: "See every difference" }).boundingBox())!;
  expect(compare.y).toBeGreaterThan(top.y + top.height);
  expect(compare.y).toBeLessThan(preview.y);
  await expect(page.locator("main footer")).toBeVisible();
  const next = (await page.getByRole("button", { name: "Continue" }).boundingBox())!;
  expect(next.y).toBeGreaterThan(preview.y + preview.height);
});
