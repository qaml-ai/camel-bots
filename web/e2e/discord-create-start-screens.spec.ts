import { expect, test, type Page } from "@playwright/test";

/**
 * Start screens (web/src/lib/start-screens.ts): `/new?for=<slug>` words the create flow's first step for the
 * camelai.com page a link came from, and `&add=<id>,<id>` starts it with those add-ons on.
 */

const heading = (page: Page) => page.getByRole("heading", { level: 1 });
const box = (page: Page) => page.getByRole("textbox");
const ideas = (page: Page) => page.getByRole("group", { name: "Or start from an idea:" });
const addOns = (page: Page) => page.getByRole("group", { name: "Add to your bot:" });
const addOn = (page: Page, label: string) => addOns(page).getByRole("button", { name: label, exact: true });
const button = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true });

const MODERATION = "Give moderators /warn, /timeout, /kick and /ban commands, and keep a list of each member's warnings.";
const EMBEDS = "Post each report in #mod-log as a red embed with the member's picture.";
const PURGE = "Give moderators a /purge command that deletes the last 50 messages.";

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
  await expect(page.getByText("It joins your voice channel, listens, and can talk back. Describe it in your own words.")).toBeVisible();
  await expect(box(page)).toHaveAccessibleName("What should your voice bot do?");
  await expect(box(page)).toHaveValue("");
  await expect(box(page)).toBeFocused();
  await expect(ideas(page).getByRole("button")).toHaveText(["🎙️ Answers by name", "🎮 Game buddy", "📝 Call recap", "🧠 Trivia host", "🐉 Dungeon Master", "🏴‍☠️ Talking character"]);
  await expect(addOns(page).getByRole("button")).toHaveText(["Character voice", "Joins by itself", "Only answers to its name", "Looks things up", "Call notes"]);

  await ideas(page).getByRole("button", { name: "Game buddy" }).click();
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play");
  await addOn(page, "Character voice").click();
  await expect(addOn(page, "Character voice")).toHaveAttribute("aria-pressed", "true");
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play\nGive it a character voice, like a cheerful cartoon cat.");
  await addOn(page, "Character voice").click();
  await expect(addOn(page, "Character voice")).toHaveAttribute("aria-pressed", "false");
  await expect(box(page)).toHaveValue("A funny game buddy in our voice chat that answers game questions while we play");

  // An idea is a new start: it replaces the words, the add-ons' sentences with them, and unmarks them.
  await addOn(page, "Joins by itself").click();
  await ideas(page).getByRole("button", { name: "Trivia host" }).click();
  await expect(box(page)).toHaveValue("Host a trivia game out loud in our voice channel and keep everyone's score");
  await expect(addOn(page, "Joins by itself")).toHaveAttribute("aria-pressed", "false");
});

test("moderation: a prefill, add-ons in groups, some on from the link; an edited sentence is left alone", async ({ page }) => {
  await page.goto("/new?for=moderation&add=embeds,nope&mock=seeded&fast");
  await expect(heading(page)).toHaveText("What should your moderation bot do?");
  await expect(ideas(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}`);
  // The cursor at the end, ready to type.
  await expect(box(page)).toBeFocused();
  expect(await box(page).evaluate((element: HTMLTextAreaElement) => element.selectionStart === element.value.length)).toBe(true);
  await expect(addOns(page).getByRole("group")).toHaveText([/^Rules/, /^Logs and commands/]);
  await expect(addOns(page).getByRole("group", { name: "Rules" }).getByRole("button")).toHaveText(["Time-out at 3 warnings", "Blocked words", "Stop mass deletes"]);
  await expect(addOn(page, "Report cards")).toHaveAttribute("aria-pressed", "true");
  await expect(addOn(page, "/purge command")).toHaveAttribute("aria-pressed", "false");

  await addOn(page, "/purge command").click();
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}\n${PURGE}`);
  // Changed by hand: clicking again unmarks it, and the words stay as they are.
  await box(page).fill(`${MODERATION}\n${EMBEDS}\n${PURGE.replace("50", "20")}`);
  await addOn(page, "/purge command").click();
  await expect(addOn(page, "/purge command")).toHaveAttribute("aria-pressed", "false");
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}\n${PURGE.replace("50", "20")}`);

  // Through the steps and back: the screen, the words and what's on are all kept.
  await button(page, "Continue").click();
  await expect(page).toHaveURL(/\/new\?for=moderation&add=embeds%2Cnope&step=app$/);
  await button(page, "Back").click();
  await expect(heading(page)).toHaveText("What should your moderation bot do?");
  await expect(box(page)).toHaveValue(`${MODERATION}\n${EMBEDS}\n${PURGE.replace("50", "20")}`);
  await expect(addOn(page, "Report cards")).toHaveAttribute("aria-pressed", "true");
});

test("add-ons work from the keyboard, with a focus ring for the keyboard only", async ({ page }) => {
  await page.goto("/new?for=moderation&mock=seeded&fast");
  const first = addOn(page, "Time-out at 3 warnings");
  await first.click();
  await expect(first).toHaveAttribute("aria-pressed", "true");
  await expect(first).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Tab");
  const next = addOn(page, "Blocked words");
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
  await page.keyboard.press("Tab");
  await expect(ideas(page).getByRole("button", { name: "Answers by name" })).toBeFocused();
  await expect(ideas(page).getByRole("button", { name: "Answers by name" })).toHaveCSS("outline-style", "solid");
});

test("roblox: its title and ideas, no add-ons; a new account keeps the start screen through signing in", async ({ page }) => {
  await page.goto("/new?for=roblox&mock=new&fast");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page).toHaveURL(/\/new\?for=roblox/);
  await expect(heading(page)).toHaveText("What should your Roblox bot do?");
  await expect(ideas(page).getByRole("button")).toHaveText(["🚓 Roleplay sessions", "⏱️ Shift logs", "📋 Applications", "✅ Roblox verify", "🏆 Tournaments"]);
  await expect(addOns(page)).toHaveCount(0);
  await ideas(page).getByRole("button", { name: "Shift logs" }).click();
  await expect(box(page)).toHaveValue("Let staff clock in and out of shifts, and post a weekly leaderboard of hours");
});
