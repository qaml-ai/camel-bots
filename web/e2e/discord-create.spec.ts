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

  // Ideas, from the simple ones to what people built most: one click fills the box.
  const ideas = page.getByRole("group", { name: "Or start from an idea:" }).getByRole("button");
  await expect(ideas).toHaveText(["🎲 Dice roller", "🧠 Trivia night", "👋 Welcome people", "💡 Fun facts", "💬 AI chat buddy", "🎫 Support tickets", "🛡️ Moderation", "✅ Verify and roles"]);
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
  await expect(discord).toContainText("camel takes on its name and picture");
  await look.uncheck();
  await expect(discord).toContainText("replies come from camel");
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
  await expect(page.getByRole("button", { name: "Built mochi · checks passed" })).toBeVisible();
  await expect(rail(page).getByRole("link", { name: /^mochi,/ })).toHaveText("🎲");
  // Made with its look: its emoji as its picture.
  const made = await page.evaluate(() => JSON.parse(window.sessionStorage.getItem("camel-bots:mock") ?? "{}"));
  expect(made.bots?.find((entry: { bot: { name: string } }) => entry.bot.name === "mochi")?.profile?.avatarUrl).toMatch(/^data:image\/png;base64,/);
  // Sent once: not again when the chat opens again.
  await page.reload();
  await expect(page.getByText(/is ready to try/)).toBeVisible();
  await expect(asked).toHaveCount(1);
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

  // mochi is taken in seeded mode, so it's the next idea; 🎲 🧠 👋 are mochi's, quizzy's and penny's.
  await expect(name(page)).toHaveValue("clatter");
  await expect(page.getByRole("radio", { name: "Picture 💡" })).toBeChecked();
  for (const emoji of ["🎲", "🧠", "👋"]) await expect(page.getByRole("radio", { name: `Picture ${emoji}` })).toHaveCount(0);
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
  // A short step: right under it, no fade.
  let bar = (await footer(page).boundingBox())!;
  expect(bar.y + bar.height).toBeLessThan(600);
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
  await expect(page.getByRole("radio", { name: "Picture 🧠" })).toHaveCount(0);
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
