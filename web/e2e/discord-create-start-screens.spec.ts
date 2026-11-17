import { expect, test, type Page } from "@playwright/test";

/**
 * Start screens (web/src/lib/start-screens.ts): `/new?for=<slug>` words the create flow's first step for the
 * camelai.com page a link came from, and `&add=<id>,<id>` starts it with those add-ons on.
 */

const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const box = (page: Page) => page.getByRole("textbox");
const ideas = (page: Page) => page.getByRole("group", { name: "Or start from an idea:" });
const addOns = (page: Page) => page.getByRole("group", { name: "Add a line:" });
const addOn = (page: Page, label: string) => addOns(page).getByRole("button", { name: label, exact: true });
const button = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true });

const MODERATION = "Give moderators /warn, /timeout, /kick and /ban commands, and keep a list of each member's warnings.";
const EMBEDS = "Post each warning, timeout, kick and ban in a #mod-log channel as a red embed with the member's picture.";
const PURGE = "Give moderators a /purge command that deletes as many recent messages as they choose, up to 100.";

test("without a start screen, or with one it doesn't know, the first step is as it always was", async ({ page }) => {
  for (const address of ["/new?mock=seeded&fast", "/new?for=nope&add=embeds&mock=seeded&fast", "/new?for=%3Cb%3Ehi%3C%2Fb%3E&mock=seeded&fast"]) {
    await page.goto(address);
    await expect(heading(page)).toHaveText("What should your bot do?");
    await expect(page.getByText("Describe it in your own words. You can change anything later.")).toBeVisible();
    await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toHaveValue("");
    await expect(box(page)).toHaveAttribute("placeholder", "Roll dice for our D&D group, with a button to roll again");
    await expect(ideas(page).getByRole("button")).toHaveCount(9);
    await expect(addOns(page)).toHaveCount(0);
  }
});

test("voice: its own title, ideas and add-ons; an add-on adds its sentence and takes it out again", async ({ page }) => {
  await page.goto("/new?for=voice&mock=seeded&fast");
  await expect(heading(page)).toHaveText("What should your voice bot do?");
  await expect(page.getByText("It joins your voice channel and talks with you as any character you like. Describe it, or pick an idea and make it yours.")).toBeVisible();
  await expect(box(page)).toHaveAccessibleName("What should your voice bot do?");
  await expect(box(page)).toHaveValue("");
  await expect(box(page)).toBeFocused();
  await expect(ideas(page).getByRole("button")).toHaveText(["🎙️ Voice helper", "🎮 Game buddy", "📝 Call recap", "🧠 Trivia host", "🐉 Dungeon Master", "🏴‍☠️ Pirate captain"]);
  await expect(addOns(page).getByRole("button")).toHaveText(["Speak in a fun voice", "Join and leave by itself", "Only answer to its name", "Search the web"]);

  await ideas(page).getByRole("button", { name: "Game buddy" }).click();
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play");
  await addOn(page, "Speak in a fun voice").click();
  await expect(addOn(page, "Speak in a fun voice")).toHaveAttribute("aria-pressed", "true");
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play\nSpeak in a fun character voice, like a cheerful cartoon cat.");
  await addOn(page, "Speak in a fun voice").click();
  await expect(addOn(page, "Speak in a fun voice")).toHaveAttribute("aria-pressed", "false");
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play");

  // An idea is a new start: it replaces the words, the add-ons' sentences with them, and unmarks them.
  await addOn(page, "Join and leave by itself").click();
  await ideas(page).getByRole("button", { name: "Trivia host" }).click();
  await expect(box(page)).toHaveValue("Host a trivia game out loud in our voice channel and keep everyone's score");
  await expect(addOn(page, "Join and leave by itself")).toHaveAttribute("aria-pressed", "false");
});

test("moderation: a prefill, add-ons in groups, some on from the link; a chip's check always says what a click does", async ({ page }) => {
  await page.goto("/new?for=moderation&add=embeds,nope&mock=seeded&fast");
  await expect(heading(page)).toHaveText("What should your moderation bot do?");
  await expect(ideas(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}`);
  // The cursor at the end, ready to type.
  await expect(box(page)).toBeFocused();
  expect(await box(page).evaluate((element: HTMLTextAreaElement) => element.selectionStart === element.value.length)).toBe(true);
  await expect(addOns(page).getByRole("group")).toHaveText([/^Rules/, /^Logs and commands/]);
  await expect(addOns(page).getByRole("group", { name: "Rules" }).getByRole("button")).toHaveText(["Time out at 3 warnings", "Block words", "Stop mass channel deletes"]);
  await expect(addOn(page, "Log mod actions")).toHaveAttribute("aria-pressed", "true");
  await expect(addOn(page, "Bulk-delete messages")).toHaveAttribute("aria-pressed", "false");

  await addOn(page, "Bulk-delete messages").click();
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}\n${PURGE}`);
  // Changed by hand: its chip is off at once, the words stay theirs, and a click adds the sentence again.
  const edited = `${MODERATION}\n${EMBEDS}\n${PURGE.replace("100", "50")}`;
  await box(page).fill(edited);
  await expect(addOn(page, "Bulk-delete messages")).toHaveAttribute("aria-pressed", "false");
  await expect(addOn(page, "Log mod actions")).toHaveAttribute("aria-pressed", "true");
  await addOn(page, "Bulk-delete messages").click();
  await expect(box(page)).toHaveValue(`${edited}\n${PURGE}`);
  await addOn(page, "Bulk-delete messages").click();
  await expect(box(page)).toHaveValue(edited);
  // The box cleared: every chip is off, and one click brings a sentence back.
  await box(page).fill("");
  await expect(addOns(page).getByRole("button", { pressed: true })).toHaveCount(0);
  await addOn(page, "Log mod actions").click();
  await expect(box(page)).toHaveValue(EMBEDS);
  await expect(addOn(page, "Log mod actions")).toHaveAttribute("aria-pressed", "true");
  await box(page).fill(edited);

  // Through the steps and back: the screen and the words are kept; the link's add-ons leave the address with step 1.
  await button(page, "Continue").click();
  await expect(page).toHaveURL(/\/new\?for=moderation&step=app$/);
  await button(page, "Back").click();
  await expect(page).toHaveURL(/\/new\?for=moderation$/);
  await expect(heading(page)).toHaveText("What should your moderation bot do?");
  await expect(box(page)).toHaveValue(edited);
  await expect(addOn(page, "Log mod actions")).toHaveAttribute("aria-pressed", "true");
});

test("a reload or a link past step 1 starts on step 1: with the words Continue left it with, else the screen's", async ({ page }) => {
  // Your own words, then Continue, then a reload on step 2 (or the phone dropping the tab): step 1, with your words.
  await page.goto("/new?for=moderation&add=embeds&mock=seeded&fast");
  await box(page).fill("Ban anyone who posts invite links, and log it.");
  await button(page, "Continue").click();
  await expect(page).toHaveURL(/\/new\?for=moderation&step=app$/);
  await page.reload();
  await expect(page).toHaveURL(/\/new\?for=moderation$/);
  await expect(heading(page)).toHaveText("What should your moderation bot do?");
  await expect(box(page)).toHaveValue("Ban anyone who posts invite links, and log it.");
  await expect(addOns(page).getByRole("button", { pressed: true })).toHaveCount(0);
  // Continue from there goes on as before.
  await button(page, "Continue").click();
  await expect(page).toHaveURL(/step=app$/);

  // A link straight past step 1, in a new tab: step 1, with the screen's own words (and the link's add-ons).
  const fresh = await page.context().newPage();
  await fresh.goto("/new?for=moderation&add=purge&step=name&mock=seeded&fast");
  await expect(fresh).toHaveURL(/\/new\?for=moderation&add=purge$/);
  await expect(box(fresh)).toHaveValue(`${MODERATION}\n${PURGE}`);
  await expect(fresh.getByRole("textbox", { name: "Name" })).toHaveCount(0);
  await fresh.close();
});

test("a filled-in box opens at its words' height, Reduce Motion on or off, and an added sentence is in view", async ({ page }) => {
  /** The box's height, and the height its words take (at least its 4 lines), as fit would make it. */
  const heights = () =>
    box(page).evaluate((element: HTMLTextAreaElement) => {
      const shown = element.getBoundingClientRect().height;
      const before = element.style.height;
      element.style.height = "auto";
      const words = element.scrollHeight;
      element.style.height = before;
      return { shown, words, half: window.innerHeight * 0.5 };
    });
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    await page.goto("/new?for=moderation&add=embeds,purge&mock=seeded&fast");
    await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}\n${PURGE}`);
    // Once the page has its width (it can start at 0 px), the box has been fitted to it.
    await expect.poll(async () => { const { shown, words } = await heights(); return Math.abs(shown - words); }, { message: reducedMotion }).toBeLessThanOrEqual(2);
    const { shown, half } = await heights();
    expect(shown, reducedMotion).toBeLessThan(half);
  }

  // A box taller than half the window scrolls; an add-on's sentence goes at its end and is scrolled into view.
  await page.setViewportSize({ width: 1440, height: 500 });
  await page.goto("/new?for=moderation&mock=seeded&fast");
  await box(page).fill(`${MODERATION}\n${"More rules.\n".repeat(20)}`);
  await box(page).evaluate((element: HTMLTextAreaElement) => (element.scrollTop = 0));
  await addOn(page, "Bulk-delete messages").click();
  await expect.poll(() => box(page).evaluate((element: HTMLTextAreaElement) => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThanOrEqual(2);
});

test("an add-on that adds its sentence flashes the box's border, as the previews flash; taking one out, or an idea, doesn't", async ({ page }) => {
  await page.goto("/new?for=voice&mock=seeded&fast");
  const flash = page.locator("[data-flash]");
  await ideas(page).getByRole("button", { name: "Game buddy" }).click();
  await expect(flash).toHaveCount(0);
  await addOn(page, "Search the web").click();
  await expect(flash).toHaveAttribute("data-flash", "1");
  // dc-callout's timing: 1 s twice (250 ms in, 500 ms held, 250 ms out), over the border, taking no room.
  await expect(flash).toHaveCSS("animation-name", "dc-callout-border");
  await expect(flash).toHaveCSS("animation-duration", "1s");
  await expect(flash).toHaveCSS("animation-iteration-count", "2");
  await expect(flash).toHaveCSS("position", "absolute");
  await expect(flash).toHaveCSS("box-shadow", "none");
  // Held, it's lavender blue.
  await page.evaluate(() => document.getAnimations().forEach((animation) => ((animation.currentTime = 500), animation.pause())));
  await expect(flash).toHaveCSS("border-top-color", "rgb(124, 134, 255)");
  await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
  await expect(flash).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
  // Taken out: no flash. Another added: a new one.
  await addOn(page, "Search the web").click();
  await expect(flash).toHaveAttribute("data-flash", "1");
  await addOn(page, "Speak in a fun voice").click();
  await expect(flash).toHaveAttribute("data-flash", "2");

  // With Reduce Motion on, as the previews: it doesn't show.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/new?for=voice&mock=seeded&fast");
  await addOn(page, "Search the web").click();
  await expect(flash).toHaveAttribute("data-flash", "1");
  await expect(flash).toHaveCSS("border-top-color", "rgba(0, 0, 0, 0)");
});

test("add-ons work from the keyboard, with a focus ring for the keyboard only", async ({ page }) => {
  await page.goto("/new?for=moderation&mock=seeded&fast");
  const first = addOn(page, "Time out at 3 warnings");
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(first).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Tab");
  const next = addOn(page, "Block words");
  await expect(next).toBeFocused();
  await expect(next).toHaveCSS("outline-style", "solid");
  await expect(next).toHaveCSS("outline-width", "2px");
  await expect(next).toHaveCSS("outline-offset", "2px");
  await expect(next).toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Space");
  await expect(next).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Enter");
  await expect(next).toHaveAttribute("aria-pressed", "false");
  await expect(box(page)).toHaveValue(`${MODERATION}\nTime members out for an hour at their third warning.`);

  // The ideas' too.
  await page.goto("/new?for=voice&mock=seeded&fast");
  const idea = ideas(page).getByRole("button", { name: "Game buddy" });
  await idea.click();
  await expect(idea).toHaveCSS("outline-style", "none");
  // A click puts the idea in the box, and focus with it; Tab goes on to the first idea.
  await expect(box(page)).toBeFocused();
  // The box's microphone, then the ideas.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Speak instead of typing" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(ideas(page).getByRole("button", { name: "Voice helper" })).toBeFocused();
  await expect(ideas(page).getByRole("button", { name: "Voice helper" })).toHaveCSS("outline-style", "solid");
});

test("roblox: its title and ideas, no add-ons; a new account keeps the start screen through signing in", async ({ page }) => {
  await page.goto("/new?for=roblox&mock=new&fast");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page).toHaveURL(/\/new\?for=roblox/);
  await expect(heading(page)).toHaveText("What should your Roblox Discord bot do?");
  await expect(ideas(page).getByRole("button")).toHaveText(["🚓 SSU votes", "⏱️ Shift logs", "📋 Applications", "⚠️ Infraction logs", "📢 Server updates", "🏆 Tournaments"]);
  await expect(addOns(page)).toHaveCount(0);
  await ideas(page).getByRole("button", { name: "Shift logs" }).click();
  await expect(box(page)).toHaveValue("Let officers and firefighters clock in and out of shifts, and post a weekly leaderboard of hours");
});

test("a screen's kind previews its own-app command and keeps its suggested app name", async ({ page }) => {
  await page.goto("/new?for=poll&mock=seeded&fast");
  await expect(box(page)).toHaveValue(/^Make \/poll with a question/);
  await button(page, "Continue").click();
  await expect(page.getByText("Commands like /hello")).toBeVisible();
  await button(page, "Continue").click();
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Name it (Pip|Biscuit|Sprout|Pebble)/ })).toBeVisible();
  await button(page, "Back").click();
  await button(page, "Back").click();
  await box(page).fill("Post a trivia question every morning, with answer buttons");
  await button(page, "Continue").click();
  await expect(page.getByText("Commands like /trivia")).toBeVisible();
  await button(page, "Continue").click();
  await expect(page.getByRole("listitem").filter({ hasText: /^Name it (Quizzy|Brainy|Pop)/ })).toBeVisible();
});
