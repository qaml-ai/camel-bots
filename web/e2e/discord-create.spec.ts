import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** The Discord-style UI's create flow (docs/discord-ui.md "Making a bot"). */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const dots = (page: Page) => page.getByRole("navigation", { name: "Steps" });
const box = (page: Page) => page.getByRole("textbox", { name: "What should your bot do?" });
const name = (page: Page) => page.getByRole("textbox", { name: "Name" });
const button = (page: Page, label: string | RegExp) => page.getByRole("button", { name: label, exact: typeof label === "string" });
const radio = (page: Page, label: RegExp) => page.getByRole("radio", { name: label });
const footer = (page: Page) => page.locator("main footer");
/** camelBot's own About me, as demo mode has it. */
const CAMEL_BIO = "The easiest way to build a full scale Discord bot. Get started bots.camelai.com";
/** The line Camel adds at the end of every bot's About me (src/shared/made-with.ts). */
const MADE_WITH = "Made with camelAI · bots.camelai.com";
/** An emoji's choice in the picture picker, as drawn: on the colour picking it gives. */
const chip = (page: Page, emoji: string) => page.getByRole("radio", { name: `Picture ${emoji}` }).locator("xpath=following-sibling::span");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
/** A bot's look in Discord as the mock server keeps it (null: none). */
const savedLook = (page: Page, botName: string) =>
  page.evaluate((botName) => {
    const state = JSON.parse(window.sessionStorage.getItem("camel-bots:mock") ?? "{}");
    return (state.bots?.find((entry: { bot: { name: string } }) => entry.bot.name === botName)?.profile ?? null) as { avatarUrl: string | null; bannerUrl: string | null; bio: string | null } | null;
  }, botName);
/** From a description to "Name your bot", on Camel's app. */
async function toName(page: Page, words: string) {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill(words);
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(name(page)).toBeVisible();
}
const fade = (page: Page) => footer(page).evaluate((element) => getComputedStyle(element, "::before").opacity);
const heading = (page: Page) => page.getByRole("heading", { level: 1 });

/**
 * The mock server, reached from inside the page (mock mode): your bots' names as it has them, and a
 * bot made behind the flow's back, as another tab would.
 */
const serverNames = (page: Page) =>
  page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    return ((await api.bots()) as Array<{ name: string }>).map((bot) => bot.name).sort();
  });
const makeElsewhere = (page: Page, botName: string) =>
  page.evaluate(
    async (botName) => {
      const { api } = window as unknown as MockWindow;
      await api.createBot({ name: botName, description: "Made in another tab" });
    },
    botName,
  );

/** "Step 2 of 3", and that many dots. */
async function expectStep(page: Page, at: number, of: number) {
  await expect(dots(page)).toContainText(`Step ${at} of ${of}`);
  await expect(dots(page).getByRole("button")).toHaveCount(of);
  await expect(dots(page).getByRole("button", { name: new RegExp(`^Step ${at}:`) })).toHaveAttribute("aria-current", "step");
}

test("a brand-new user lands in the flow, and Create opens the chat with the bot's build started", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();

  // No bots yet: the flow, with no rail and nothing to close.
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await expect(page.getByRole("link", { name: "Close" })).toHaveCount(0);
  await expectStep(page, 1, 3);
  await expect(box(page)).toBeFocused();
  await expect(button(page, "Continue")).toBeDisabled();

  // Ideas: the voice chat bot first (its New badge comes and goes with the date), then from the simple ones to what
  // people built most. One click fills the box.
  const ideas = page.getByRole("group", { name: "Or start from an idea:" }).getByRole("button");
  await expect(ideas).toHaveText([/^🎙️ Voice chat bot/, "🎲 Dice roller", "🧠 Trivia night", "👋 Welcome people", "💡 Fun facts", "💬 AI chat buddy", "🎫 Support tickets", "🛡️ Moderation", "✅ Verify and roles"]);
  await button(page, "Support tickets").click();
  await expect(box(page)).toHaveValue(/^Let members open a support ticket with a button/);
  await expect(box(page)).toBeFocused();
  await expect(button(page, "Continue")).toBeEnabled();
  await button(page, "Dice roller").click();
  await expect(box(page)).toHaveValue("Roll dice for our D&D group, with a button to roll again");
  await button(page, "Continue").click();

  await expect(page).toHaveURL(/\/new\?step=app$/);
  await expect(page.getByRole("heading", { name: "Choose how your bot appears in Discord" })).toBeVisible();
  await expectStep(page, 2, 3);
  await expect(radio(page, /^Camel's app/)).toBeChecked();
  await expect(page.getByText("Commands like /mochi roll")).toBeVisible();
  await expect(page.getByText("Commands like /roll")).toBeVisible();
  await button(page, "Continue").click();

  await expect(page).toHaveURL(/\/new\?step=name$/);
  await expectStep(page, 3, 3);
  await expect(name(page)).toHaveValue("mochi");
  await expect(name(page)).toBeFocused();
  await expect(page.getByRole("radio", { name: "Picture 🎲" })).toBeChecked();
  const discord = page.getByRole("region", { name: "In Discord" });
  await expect(discord).toContainText("/mochi roll");
  await expect(discord).toContainText("mochi, roll");
  // Its look in Discord, from the start: camel takes on its name and picture there. Unticked, replies come from camel.
  const look = page.getByRole("checkbox", { name: /Use this name and picture in Discord/ });
  await expect(look).toBeChecked();
  await expect(discord).toContainText("camelBot takes on its name and picture");
  await look.uncheck();
  await expect(discord).toContainText("replies come from camelBot");
  await look.check();
  await expect(page.getByRole("region", { name: "In Camel" })).toContainText("mochi");

  // Nothing is built until Create; then the chat with camel-builder opens on it, building it from what was asked.
  expect(await serverNames(page)).toEqual([]);
  await button(page, "Create mochi").click();
  await expect(page).toHaveURL(/\/$/);
  expect(await serverNames(page)).toEqual(["mochi"]);
  const asked = page.getByRole("article", { name: "Rowan" });
  await expect(asked).toHaveCount(1);
  await expect(asked).toContainText("@mochi Roll dice for our D&D group, with a button to roll again");
  await expect(page.getByRole("region", { name: "mochi's test channel" })).toBeVisible();
  await expect(page.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("button", { name: /^Built mochi · checks passed/ })).toBeVisible();
  await expect(rail(page).getByRole("link", { name: /^mochi,/ })).toHaveText("🎲");
  // Made with its look: its emoji as its picture.
  const made = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("camel-bots:mock") ?? "{}"));
  expect(made.bots?.find((entry: { bot: { name: string } }) => entry.bot.name === "mochi")?.profile?.avatarUrl).toMatch(/^data:image\/png;base64,/);
  // Sent once: not again when the chat opens again.
  await page.reload();
  await expect(page.getByText(/is ready to try/)).toBeVisible();
  await expect(asked).toHaveCount(1);
});

test("the voice chat bot idea is marked New until 2026-11-17, then the badge goes by itself", async ({ page }) => {
  const ideas = page.getByRole("group", { name: "Or start from an idea:" });
  // The last minute before: a NEW pill, and "(new)" for screen readers.
  await page.clock.setFixedTime(new Date("2026-11-16T23:59:00Z"));
  await page.goto("/new?mock=seeded&fast");
  await expect(ideas.getByRole("button").first()).toHaveAccessibleName("Voice chat bot (new)");
  const pill = ideas.getByText("New", { exact: true });
  await expect(pill).toHaveCount(1);
  await expect(pill).toBeVisible();
  await expect(pill).toHaveCSS("text-transform", "uppercase");
  await expect(pill).toHaveCSS("animation-name", "none");
  await button(page, "Voice chat bot (new)").click();
  await expect(box(page)).toHaveValue("A voice chat bot that joins our voice channel when we use /join, and answers out loud when someone says its name");

  // From 2026-11-17 (UTC): the same idea, still first, with no badge.
  await page.clock.setFixedTime(new Date("2026-11-17T00:00:00Z"));
  await page.reload();
  await expect(ideas.getByRole("button").first()).toHaveAccessibleName("Voice chat bot");
  await expect(ideas.getByRole("button").first()).toHaveText("🎙️ Voice chat bot");
  await expect(pill).toHaveCount(0);
});

test("Back keeps what you typed and picked; the dots go back too", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Roll dice for my group, called Ziggy");
  // Enter continues; Shift+Enter is a new line.
  await box(page).press("Enter");
  await expectStep(page, 2, 3);

  await button(page, "Back").click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(box(page)).toHaveValue("Roll dice for my group, called Ziggy");
  await button(page, "Continue").click();
  await button(page, "Continue").click();

  await expect(name(page)).toHaveValue("ziggy");
  await name(page).fill("zig");
  await page.getByRole("radio", { name: "Picture 🐙" }).check({ force: true });
  await button(page, "Back").click();
  await expectStep(page, 2, 3);
  await button(page, "Continue").click();
  await expect(name(page)).toHaveValue("zig");
  await expect(page.getByRole("radio", { name: "Picture 🐙" })).toBeChecked();

  // A done step's dot goes back to it. A step with no field of its own takes focus on its heading.
  await dots(page).getByRole("button", { name: "Step 2: How it shows up, go back" }).click();
  await expect(heading(page)).toHaveText("Choose how your bot appears in Discord");
  await expect(heading(page)).toBeFocused();
  await button(page, "Continue").click();
  await dots(page).getByRole("button", { name: "Step 1: What it does, go back" }).click();
  await expect(box(page)).toHaveValue("Roll dice for my group, called Ziggy");
  await expect(dots(page).getByRole("button", { name: /^Step 3:/ })).toBeDisabled();
  // The browser's Back does too.
  await page.goBack();
  await expect(name(page)).toHaveValue("zig");
});

test("3 steps on Camel's app, 4 on your own app", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await expectStep(page, 1, 3);
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await expectStep(page, 2, 3);

  await radio(page, /^Your own app/).check({ force: true });
  await expectStep(page, 2, 4);
  await button(page, "Back").click();
  await expectStep(page, 1, 4);
  await button(page, "Continue").click();
  await expect(radio(page, /^Your own app/)).toBeChecked();
  await button(page, "Continue").click();
  await expect(page).toHaveURL(/step=connect$/);
  await expectStep(page, 3, 4);
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeVisible();

  // Back to the choice in place of the connect step, not as another page in the history.
  const entries = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "Use Camel's app instead" }).click();
  await expectStep(page, 2, 3);
  await expect(radio(page, /^Camel's app/)).toBeChecked();
  await expect(heading(page)).toBeFocused();
  expect(await page.evaluate(() => history.length)).toBe(entries);
  await button(page, "Continue").click();
  await expectStep(page, 3, 3);
  await expect(page.getByRole("heading", { name: "Name your bot" })).toBeVisible();
});

test("a name's rules show only when it breaks one, with a one-click fix; pictures your bots use are left out", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Roll dice for our D&D group");
  await button(page, "Continue").click();
  await button(page, "Continue").click();

  // mochi is taken in seeded mode, so it's the next idea; 🎲 🧠 👋 on their own colours are mochi's, quizzy's and
  // penny's, so they're offered on another colour.
  await expect(name(page)).toHaveValue("clatter");
  await expect(page.getByRole("radio", { name: "Picture 💡" })).toBeChecked();
  for (const [emoji, own] of [["🎲", "rgb(88, 101, 242)"], ["🧠", "rgb(230, 126, 34)"], ["👋", "rgb(35, 165, 90)"]]) {
    await expect(chip(page, emoji)).not.toHaveCSS("background-color", own);
  }
  await expect(page.getByText(/Use letters|saved for Camel|already have/)).toHaveCount(0);

  // Capitals and spaces aren't a problem: as they're typed, capitals become lowercase (a phone capitalizes the first
  // letter) and spaces dashes.
  await name(page).fill("");
  await name(page).pressSequentially("Brainy Bot");
  await expect(name(page)).toHaveValue("brainy-bot");
  await expect(name(page)).toHaveAttribute("aria-invalid", "false");
  // Typed in the middle, the caret stays where it was.
  await name(page).press("Home");
  await name(page).press("ArrowRight");
  await name(page).pressSequentially("O k");
  await expect(name(page)).toHaveValue("bo-krainy-bot");
  await expect(button(page, "Create bo-krainy-bot")).toBeEnabled();

  const cases: Array<[string, RegExp, string]> = [
    ["dice bot!", /Use letters, numbers, - or _/, "dice-bot"],
    ["Mochi", /You already have a bot called mochi\./, "mochi-2"],
    ["quizzy", /You already have a bot called quizzy\./, "quizzy-2"],
    ["help", /saved for Camel itself/, "help-bot"],
    // A popular bot's name, or Discord's or camel's own: no copy of it is offered (it's still that name), only the
    // name camel suggested.
    ["mee6", /^mee6 is already a well-known Discord bot\. Discord's rules don't allow using another bot's name\. Pick a different one\./, "clatter"],
    ["carl-bot", /^carl-bot is already a well-known Discord bot\./, "clatter"],
    ["clyde", /^clyde is a name Discord uses for itself\. Pick another\./, "clatter"],
    ["camel", /saved for Camel itself/, "clatter"],
  ];
  for (const [typed, problem, fix] of cases) {
    await name(page).fill(typed);
    await expect(page.getByText(problem)).toBeVisible();
    await expect(name(page)).toHaveAttribute("aria-invalid", "true");
    await expect(button(page, /^Create/)).toBeDisabled();
    // A refused name never shows as the bot's, nor does the fix before it's picked: the previews and Create say "your
    // bot". (camel shows there anyway, as the app that replies.)
    if (fix === "clatter") {
      await expect(button(page, "Create your bot")).toBeDisabled();
      await expect(page.getByRole("region", { name: "In Camel" })).toContainText("your bot");
      for (const where of ["In Discord", "In Camel"]) await expect(page.getByRole("region", { name: where })).not.toContainText("clatter");
      if (typed !== "camel") for (const where of ["In Discord", "In Camel"]) await expect(page.getByRole("region", { name: where })).not.toContainText(typed);
    }
    await page.getByRole("button", { name: `Use “${fix}”` }).click();
    await expect(name(page)).toHaveValue(fix);
    await expect(page.getByText(problem)).toHaveCount(0);
    await expect(button(page, `Create ${fix}`)).toBeEnabled();
  }
  await name(page).fill("");
  await expect(page.getByText("Give it a name.")).toBeVisible();
  await expect(button(page, "Create your bot")).toBeDisabled();
  // Disabled buttons are grey, not a faded blue.
  await expect(button(page, "Create your bot")).toHaveCSS("background-color", "rgb(23, 23, 26)");
});

test("an address past what's filled in starts at the first step", async ({ page }) => {
  await page.goto("/new?step=name&mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(page).toHaveURL(/\/new$/);
});

test("Back and Continue sit under the step, and stick with a fade only while content scrolls under them", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Post a trivia question when asked");
  // A short step: right under it (well above the window's bottom, 900), no fade.
  let bar = (await footer(page).boundingBox())!;
  expect(bar.y + bar.height).toBeLessThan(650);
  await expect(footer(page)).not.toHaveAttribute("data-stuck");
  expect(await fade(page)).toBe("0");

  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(name(page)).toBeVisible();
  // Taller than the window: it sticks to the bottom, with the fade, until the end.
  await page.setViewportSize({ width: 1280, height: 560 });
  await expect(footer(page)).toHaveAttribute("data-stuck", "true");
  bar = (await footer(page).boundingBox())!;
  expect(Math.round(bar.y + bar.height)).toBe(560);
  await expect.poll(() => fade(page)).toBe("1");
  await footer(page).evaluate((element) => element.parentElement!.scrollTo(0, element.parentElement!.scrollHeight));
  await expect(footer(page)).not.toHaveAttribute("data-stuck");
  await expect.poll(() => fade(page)).toBe("0");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(footer(page)).not.toHaveAttribute("data-stuck");
});

test("+ opens the flow beside the rail; Close goes back", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await rail(page).getByRole("link", { name: "Make a new bot" }).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
});

test("a double click or double tap never skips a step, or makes the bot twice", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").dblclick();
  await expect(page).toHaveURL(/step=app$/);
  await expect(heading(page)).toHaveText("Choose how your bot appears in Discord");
  await page.waitForTimeout(600);
  await expect(page).toHaveURL(/step=app$/);

  await button(page, "Continue").dblclick();
  await expect(page).toHaveURL(/step=name$/);
  await expect(name(page)).toHaveValue("brainy");
  await page.waitForTimeout(600);
  expect(await serverNames(page)).toEqual(["mochi", "penny", "quizzy"]);

  await button(page, "Create brainy").dblclick();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await serverNames(page)).toEqual(["brainy", "mochi", "penny", "quizzy"]);
});

test("a name the server turns down shows under it, with focus back on it and a fix", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(name(page)).toHaveValue("brainy");
  // Another tab makes a brainy meanwhile.
  await makeElsewhere(page, "brainy");
  await button(page, "Create brainy").click();
  await expect(page.getByText("You already have a bot called brainy.").first()).toBeVisible();
  await expect(page.locator("[aria-live=assertive]")).toHaveText("You already have a bot called brainy.");
  await expect(name(page)).toBeFocused();
  await expect(name(page)).toHaveAttribute("aria-invalid", "true");
  await expect(button(page, "Create brainy")).toBeDisabled();
  await page.getByRole("button", { name: "Use “brainy-2”" }).click();
  await button(page, "Create brainy-2").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await serverNames(page)).toEqual(["brainy", "brainy-2", "mochi", "penny", "quizzy"]);
});

test("while your bots are still loading, the flow works and its suggestion moves off a name you have", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockBots=slow");
  await expect(page.getByRole("link", { name: "Close" })).toBeVisible();
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(name(page)).toHaveValue("brainy", { timeout: 10_000 });
  // quizzy's 🧠, on its own colour, isn't suggested.
  await expect(page.getByRole("radio", { name: "Picture 🧠" })).not.toBeChecked();
  await expect(chip(page, "🧠")).not.toHaveCSS("background-color", "rgb(230, 126, 34)");
});

test("when your bots can't be listed, Close still leads out, and the server's word on a name still shows", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockBots=fail");
  await expect(page.getByRole("link", { name: "Close" })).toBeVisible();
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  // Without the list, quizzy (taken) is suggested; the server says so.
  await expect(name(page)).toHaveValue("quizzy");
  await button(page, "Create quizzy").click();
  await expect(page.getByText("You already have a bot called quizzy.").first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Use “quizzy-2”" })).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();
  await expect(page).toHaveURL(/\/$/);
});

test("its look in Discord can have a banner and an About me: shown only while it's on, and made with it at Create", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  await expect(name(page)).toHaveValue("clatter");
  const look = page.getByRole("checkbox", { name: /Use this name and picture in Discord/ });
  const about = page.getByRole("textbox", { name: /About me/ });
  const profile = page.getByRole("region", { name: "In Discord" }).getByRole("group", { name: "Its profile in Discord" });
  await expect(look).toBeChecked();
  await expect(button(page, "Add a banner")).toBeVisible();
  await expect(about).toHaveValue("");
  // The About me's limit is a hard stop: what fits before the line Camel adds, said under it.
  await expect(about).toHaveAttribute("maxlength", "150");
  await expect(about).toHaveAccessibleDescription(`Camel adds “${MADE_WITH}” at the end of every bot's About me.`);
  await expect(page.getByText("You can change these anytime in Settings, or ask camel-builder: it can draw a picture or banner too.")).toBeVisible();
  // Its profile, as Discord shows it: its name and picture, camelBot's username, camelBot's banner where the look has
  // none, and an About me that's the made-with line alone while it has none (not camelBot's).
  const banner = profile.locator("div").first();
  await expect(profile).toContainText("clatter");
  await expect(profile).toContainText("camelBot#8972");
  await expect(profile).toContainText(MADE_WITH);
  await expect(profile).not.toContainText(CAMEL_BIO);
  // camelBot's own banner: demo mode doesn't know it, so Camel's blue.
  await expect(banner).toHaveCSS("background-image", "none");
  await expect(banner).toHaveCSS("background-color", "rgb(88, 101, 242)");

  // A banner, shrunk as Settings does, then an About me: its profile shows both in camelBot's place.
  await page.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });
  await expect(button(page, "Change the banner")).toBeVisible();
  await expect(banner).toHaveCSS("background-image", /data:image\/png;base64,/);
  await about.fill("Rolls dice for the table.");
  await expect(profile).toContainText(/Rolls dice for the table\.\s+Made with camelAI/);
  await expect(profile).not.toContainText(CAMEL_BIO);
  // Near the limit, a quiet count.
  await about.fill("x".repeat(140));
  await expect(page.getByText("140/150")).toBeVisible();
  await about.fill("Rolls dice for the table.");

  // They're part of that look: off, they go, and camelBot's own profile shows in Discord; on again, they're kept.
  await look.uncheck();
  await expect(about).toHaveCount(0);
  await expect(button(page, /banner/)).toHaveCount(0);
  await expect(profile).toContainText("camelBot");
  await expect(profile).toContainText(CAMEL_BIO);
  await expect(page.getByRole("region", { name: "In Discord" })).toContainText("camelBot's profile");
  await look.check();
  await expect(about).toHaveValue("Rolls dice for the table.");
  await expect(button(page, "Remove the banner")).toBeVisible();

  // Removed, camelBot's banner (here, Camel's blue) shows in its place.
  await button(page, "Remove the banner").click();
  await expect(button(page, "Add a banner")).toBeVisible();
  await expect(banner).toHaveCSS("background-image", "none");
  await page.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });

  await button(page, "Create clatter").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const saved = await savedLook(page, "clatter");
  expect(saved?.avatarUrl).toMatch(/^data:image\/png;base64,/);
  expect(saved?.bannerUrl).toMatch(/^data:image\/png;base64,/);
  expect(saved?.bio).toBe("Rolls dice for the table.");
});

test("its picture: an emoji on a colour, more emoji one click away, or one uploaded, which is its picture in Camel and in Discord", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  const picker = page.getByRole("radiogroup", { name: "Picture for clatter" });
  const colors = page.getByRole("radiogroup", { name: "Background" });
  const camelCard = page.getByRole("region", { name: "In Camel" });
  // Eight emoji first, all of them one click away.
  await expect(picker.getByRole("radio")).toHaveCount(8);
  await button(page, "More emoji").click();
  await expect(picker.getByRole("radio")).toHaveCount(36);
  await expect(button(page, "Fewer emoji")).toHaveAttribute("aria-expanded", "true");
  // 🐙 on its own colour, then teal: the previews show it there.
  await page.getByRole("radio", { name: "Picture 🐙" }).check({ force: true });
  await expect(colors.getByRole("radio", { name: "Purple" })).toBeChecked();
  await colors.getByRole("radio", { name: "Teal" }).check({ force: true });
  await expect(chip(page, "🐙")).toHaveCSS("background-color", "rgb(22, 160, 133)");
  await expect(camelCard.locator("[data-slot=avatar]")).toHaveCSS("background-color", "rgb(22, 160, 133)");
  // Another of your bots has 🎲 on its own colour: picked, that colour can't be.
  await page.getByRole("radio", { name: "Picture 🎲" }).check({ force: true });
  await expect(colors.getByRole("radio", { name: /^Indigo: another of your bots has this picture/ })).toBeDisabled();

  // Uploaded, it's the picture: the colours go, and Camel and Discord show it.
  await page.locator("input[name=picture]").setInputFiles({ name: "face.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByRole("radio", { name: "The picture you uploaded" })).toBeChecked();
  // In the colours' place, how to go back to an emoji.
  await expect(colors).toHaveCount(0);
  await expect(page.getByText("Pick an emoji to use it instead.")).toBeVisible();
  await expect(camelCard.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(page.getByRole("region", { name: "In Discord" }).getByRole("group", { name: "Its profile in Discord" }).locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await button(page, "Create clatter").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  // Its picture in the rail, and its look's in Discord.
  await expect(rail(page).getByRole("link", { name: /^clatter,/ }).locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  const made = (await page.evaluate(async () => (await (window as unknown as MockWindow).api.bots()).find((bot) => bot.name === "clatter")))!;
  expect(made.picture).toMatch(/^data:image\/png;base64,/);
  expect((await savedLook(page, "clatter"))?.avatarUrl).toBe(made.picture);
});

test("an emoji on a colour is made with that colour, in Camel and in its look in Discord", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  await page.getByRole("radio", { name: "Picture 💡" }).check({ force: true });
  await page.getByRole("radiogroup", { name: "Background" }).getByRole("radio", { name: "Pink" }).check({ force: true });
  await button(page, "Create clatter").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(rail(page).getByRole("link", { name: /^clatter,/ }).locator("[data-slot=avatar]")).toHaveCSS("background-color", "rgb(224, 69, 123)");
  const made = (await page.evaluate(async () => (await (window as unknown as MockWindow).api.bots()).find((bot) => bot.name === "clatter")))!;
  expect([made.avatarEmoji, made.avatarColor, made.picture]).toEqual(["💡", "#e0457b", null]);
  expect((await savedLook(page, "clatter"))?.avatarUrl).toMatch(/^data:image\/png;base64,/);
});

test("without its look in Discord, Create saves none, banner and About me included", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  await page.getByRole("textbox", { name: /About me/ }).fill("Rolls dice for the table.");
  await page.getByRole("checkbox", { name: /Use this name and picture in Discord/ }).uncheck();
  await button(page, "Create clatter").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await savedLook(page, "clatter")).toBeNull();
});

test("when its look in Discord doesn't save, the bot is still made, and a notice says so and opens Settings", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  await page.getByRole("textbox", { name: /About me/ }).fill("Rolls dice for the table.");
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    api.saveServerProfile = async () => {
      throw new Error("Something went wrong. Try again.");
    };
  });
  await button(page, "Create clatter").click();
  // Made, and building: the chat opens on it as always.
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await serverNames(page)).toContain("clatter");
  expect(await savedLook(page, "clatter")).toBeNull();
  const notice = page.getByRole("listitem").filter({ hasText: "clatter's look didn't save" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("clatter is made, but replies as camelBot for now. Try again in Settings, in the Look in Discord section.");
  await notice.getByRole("button", { name: "Open Settings" }).click();
  await expect(page).toHaveURL(/\/bots\/[^/?]+\?tab=settings$/);
  await expect(page.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel").getByRole("region", { name: "Look in Discord" })).toBeVisible();
});

test("when only its banner doesn't save, the notice says just that: the rest of its look did", async ({ page }) => {
  await toName(page, "Roll dice for our D&D group");
  await page.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("textbox", { name: /About me/ }).fill("Rolls dice for the table.");
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const save = api.saveServerProfile.bind(api);
    api.saveServerProfile = async (id, patch) => {
      if (patch?.banner) throw new Error("Something went wrong. Try again.");
      return save(id, patch);
    };
  });
  await button(page, "Create clatter").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const notice = page.getByRole("listitem").filter({ hasText: "clatter's banner didn't save" });
  await expect(notice).toContainText("The rest of its look did. Try again in Settings, in the Look in Discord section.");
  await expect(page.getByText(/replies as camelBot for now/)).toHaveCount(0);
  const saved = await savedLook(page, "clatter");
  expect([saved?.avatarUrl?.slice(0, 15), saved?.bio, saved?.bannerUrl]).toEqual(["data:image/png;", "Rolls dice for the table.", null]);
});
