import { expect, test, type Page } from "@playwright/test";

/** The create flow's step 2: the two choices, the scene preview, and "See every difference". */

const tab = (page: Page, name: string) => page.getByRole("tab", { name });
const stage = (page: Page) => page.getByRole("img", { name: /, with / });
const cards = (page: Page) => page.getByRole("radiogroup", { name: "Your bot's Discord app" });
const scroller = (page: Page) => page.locator("main footer").locator("..");

/** Seeded mode has mochi, quizzy and penny, so a trivia bot is "brainy", and its own app "Brainy". */
async function toStep2(page: Page, beforeContinue?: () => Promise<void>) {
  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await beforeContinue?.();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Choose your bot's Discord app" })).toBeVisible();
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
  await expect(stage(page)).toHaveAccessibleName("Commands, with Camel's app");
  await expect(cards(page)).toContainText("Ready now. Nothing to set up.");
  await expect(cards(page)).toContainText("Fully yours, with no extra limits.");

  await page.clock.runFor(7000);
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await expect(stage(page)).toHaveAccessibleName("Chatting, with Camel's app");

  // Picking the other card switches the window to it, keeping the scene.
  await pickCard(page, "Your own app");
  await expect(stage(page)).toHaveAccessibleName("Chatting, with your own app");
  await expect(tab(page, "Chatting")).toHaveAttribute("aria-selected", "true");
  await pickCard(page, "Camel's app");
  await page.mouse.move(5, 895);

  await page.clock.runFor(8000);
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  await page.clock.runFor(5000);
  await expect(tab(page, "DMs")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "tour");

  await page.clock.runFor(10_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(carousel).toHaveAttribute("data-mode", "rest");
  await expect(stage(page)).toContainText("its name and picture in this server");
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
  await expect(stage(page)).toContainText("its profile in this server");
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
  await expect(stage(page)).not.toContainText("its name and picture in this server");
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
  // On Camel's app the reply comes with its look, brainy, under "Rowan used [brainy trivia]" (no "/").
  await expect(stage(page)).toContainText("its name and picture in this server");
  // (Its picture, its emoji, comes between.)
  await expect(stage(page)).toContainText(/used brainy trivia\S*brainy\s*APP/u);
  await page.clock.runFor(30_000);
  await expect(tab(page, "Commands")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("[data-mode]")).toHaveAttribute("data-mode", "rest");

  await tab(page, "Chatting").click();
  await expect(stage(page)).toContainText("starts with its name");
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "Profile")).toBeFocused();
  await expect(tab(page, "Profile")).toHaveAttribute("aria-selected", "true");
  // Its look in this server: its name and APP, camelBot#8972 and the commands badge in small print (the label says
  // why), its own About me with camelBots' line after it, no status of its own, and the message box.
  await expect(stage(page)).toContainText("its profile in this server: camelBot in small print");
  await expect(stage(page)).toContainText(/brainy\s*APP\s*camelBot#8972\s*\{\/\}\s*Posts trivia questions and keeps score\.\s*Made with camelAI\s·\sbots\.camelai\.com\s*Message @brainy/);
  await expect(stage(page)).not.toContainText("🎯 Playing trivia");
  // DMs are with camelBot: a look is per server.
  await tab(page, "DMs").click();
  await expect(stage(page)).toContainText(/camelBot\s*APP.*camelBot shows its name on top/);
  await tab(page, "Profile").click();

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

test("Camel's card shows an amber safety box below its facts and the own-app card shows setup", async ({ page }) => {
  await toStep2(page);
  const card = (title: string) => cards(page).locator("label").filter({ has: page.getByText(title, { exact: true }) });
  const camel = card("Camel's app");
  const box = camel.locator("[data-slot=app-catch]");
  await expect(box.getByText("Safety limits", { exact: true })).toBeVisible();
  await expect(box.locator("svg")).toHaveClass(/\btext-warning\b/);
  await expect(box.getByRole("listitem")).toHaveText([
    "No welcome DMs. Only DMs you, server owners and people who use it.",
    "Up to 10 kicks or bans an hour",
  ]);
  const lastFact = (await camel.getByText("Shows as camelBot in DMs").boundingBox())!;
  expect((await box.boundingBox())!.y).toBeGreaterThanOrEqual(lastFact.y + lastFact.height);
  const setup = card("Your own app").locator("[data-slot=app-catch]");
  await expect(setup.getByText("About 5 minutes to set up")).toBeVisible();
  await expect(setup.getByText("We walk you through it on Discord's site.")).toBeVisible();
  await expect(setup.getByRole("list")).toHaveCount(0);
});

test("See every difference shows setup and safety first, keeps the headers in view and lets you pick an app", async ({ page }) => {
  await toStep2(page);
  const open = page.getByRole("button", { name: "See every difference" });
  await open.click();
  const dialog = page.getByRole("dialog", { name: "Camel's app or your own?" });
  await expect(dialog.getByRole("heading", { name: "Camel's app or your own?" })).toBeFocused();
  const groups = dialog.getByRole("heading", { level: 3 });
  const rows = dialog.getByRole("heading", { level: 4 });
  const initialRows = ["Setting it up", "Who it can DM", "How many DMs", "Server invites in DMs", "Kicks and bans"];
  await expect(groups).toHaveText(["Getting started", "Safety limits"]);
  await expect(rows).toHaveText(initialRows);
  const setup = dialog.getByRole("region", { name: "Getting started" }).getByRole("group", { name: "Setting it up" });
  await expect(setup.locator("p")).toHaveText([
    "Nothing to set up.", "You make it on Discord's site and copy one code back here. We walk you through it.",
  ]);
  const safety = dialog.getByRole("region", { name: "Safety limits" });
  await expect(safety).toContainText("If Discord ever blocks camelBot's DMs, DMs pause for every Camel bot until we fix it.");
  const cells = (name: string) => safety.getByRole("group", { name, exact: true }).locator("p");
  await expect(cells("Who it can DM")).toHaveText([
    "You, the server's owner, and people who used it in the last 7 days. No welcome DMs. Using it means a command, a button or form, an @mention, a reply, a reaction or a DM to it. Starting a message with its name doesn't count.",
    "Anyone in its servers",
  ]);
  await expect(cells("How many DMs")).toHaveText([
    "20 an hour, 100 a day. All your bots together: 40 an hour, 200 a day. All Camel bots together: 200 an hour. DMs to you, and replies in DMs people start, don't count.",
    "No extra limit",
  ]);
  await expect(cells("Server invites in DMs")).toHaveText(["Only in DMs to you. Post them in a channel instead.", "Allowed"]);
  await expect(cells("Kicks and bans")).toHaveText(["Up to 10 an hour and 30 a day, across all its servers", "No extra limit"]);
  await expect(dialog.getByRole("button", { name: "Use Camel's app" })).toHaveAttribute("aria-current", "true");

  await dialog.getByRole("button", { name: "More differences (7)" }).click();
  await expect(dialog.getByRole("heading", { level: 3, name: "How it shows up" })).toBeFocused();
  await expect(groups).toHaveText(["Getting started", "Safety limits", "How it shows up", "How people use it"]);
  await expect(rows).toHaveText([
    ...initialRows, "Name and picture", "In DMs", "Adding it to a server",
    "Commands", "Talking to it", "Voice calls", "Letting others add it",
  ]);
  const appearance = dialog.getByRole("region", { name: "How it shows up" });
  await expect(appearance.getByRole("group", { name: "Name and picture" })).toContainText(
    "Where another Camel bot with its own name and picture got there first, its profile and command replies show that bot's. Its messages still show its own.",
  );
  await expect(appearance.getByRole("group", { name: "In DMs" })).toContainText("DMs show camelBot, with your bot's name on each message.");
  const usage = dialog.getByRole("region", { name: "How people use it" });
  const commands = usage.getByRole("group", { name: "Commands" });
  await expect(commands.getByText("/brainy trivia", { exact: true })).toBeVisible();
  await expect(commands.getByText("/trivia", { exact: true })).toBeVisible();
  const others = usage.getByRole("group", { name: "Letting others add it" });
  await expect(others.locator("p")).toHaveText([
    "Turn on its link in its Settings, then share it. It can't be listed in Discord's App Directory.",
    "Share its link. You can also apply to list it in Discord's App Directory.",
  ]);
  await expect(others).toContainText("Camel's app");
  await expect(others).toContainText("Your own app");
  const head = dialog.locator("[data-slot=compare-head]");
  const before = (await head.boundingBox())!;
  await head.evaluate((element) => element.parentElement!.scrollTo(0, 10_000));
  await expect(dialog.getByRole("button", { name: "Use your own app" })).toBeInViewport();
  const after = (await head.boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThan(1);
  await expect(head).toBeInViewport();

  // Choosing closes it, and focus goes back to the button that opened it.
  await dialog.getByRole("button", { name: "Use your own app" }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await expect(cards(page).getByRole("radio", { name: /^Your own app/ })).toBeChecked();
  await expect(page.getByRole("navigation", { name: "Steps" })).toContainText("Step 2 of 4");
  await expect(stage(page)).toHaveAccessibleName(/with your own app/);

  await open.click();
  await expect(dialog.getByRole("button", { name: "Use your own app" })).toHaveAttribute("aria-current", "true");
  await expect(groups).toHaveText(["Getting started", "Safety limits"]);
  await expect(rows).toHaveText(initialRows);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await expect(cards(page).getByRole("radio", { name: /^Your own app/ })).toBeChecked();

  await open.click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
});

for (const [width, height] of [
  [1920, 1080],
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
  // With Camel's app's limits on the cards it's a little taller than 900 px: Back and Continue stay docked while the
  // preview scrolls under them, and at the end they're under it.
  await scroller(page).evaluate((element) => element.scrollTo(0, element.scrollHeight));
  const end = (await stage(page).boundingBox())!;
  const next = (await page.getByRole("button", { name: "Continue" }).boundingBox())!;
  expect(next.y).toBeGreaterThan(end.y + end.height);
});
