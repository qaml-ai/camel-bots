import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's create flow (?ui=discord, docs/discord-ui.md "Making a bot"). */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const dots = (page: Page) => page.getByRole("navigation", { name: "Steps" });
const box = (page: Page) => page.getByRole("textbox", { name: "What should your bot do?" });
const name = (page: Page) => page.getByRole("textbox", { name: "Name" });
const button = (page: Page, label: string | RegExp) => page.getByRole("button", { name: label, exact: typeof label === "string" });
const radio = (page: Page, label: RegExp) => page.getByRole("radio", { name: label });
const footer = (page: Page) => page.locator("main footer");
const fade = (page: Page) => footer(page).evaluate((element) => getComputedStyle(element, "::before").opacity);

/** "Step 2 of 3", and that many dots. */
async function expectStep(page: Page, at: number, of: number) {
  await expect(dots(page)).toContainText(`Step ${at} of ${of}`);
  await expect(dots(page).getByRole("button")).toHaveCount(of);
  await expect(dots(page).getByRole("button", { name: new RegExp(`^Step ${at}:`) })).toHaveAttribute("aria-current", "step");
}

test("a brand-new user lands in the flow, and Create opens the bot with its build started", async ({ page }) => {
  await page.goto("/?ui=discord&mock=new&fast");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();

  // No bots yet: the flow, with no rail and nothing to close.
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  await expect(page.getByRole("link", { name: "Close" })).toHaveCount(0);
  await expectStep(page, 1, 3);
  await expect(box(page)).toBeFocused();
  await expect(button(page, "Continue")).toBeDisabled();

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
  await expect(discord).toContainText("replies come from camel");
  await expect(page.getByRole("region", { name: "In Camel" })).toContainText("mochi");

  // Nothing is built until Create.
  await button(page, "Create mochi").click();
  await expect(page).toHaveURL(/\/bots\/bot_/);
  const builder = page.getByRole("region", { name: "Builder" });
  await expect(builder.getByText("Roll dice for our D&D group, with a button to roll again")).toBeVisible();
  await expect(builder.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
  await expect(rail(page).getByRole("link", { name: /^mochi,/ })).toHaveText("🎲");
});

test("Back keeps what you typed and picked; the dots go back too", async ({ page }) => {
  await page.goto("/new?ui=discord&mock=seeded&fast");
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

  // A done step's dot goes back to it.
  await dots(page).getByRole("button", { name: "Step 1: What it does, go back" }).click();
  await expect(box(page)).toHaveValue("Roll dice for my group, called Ziggy");
  await expect(dots(page).getByRole("button", { name: /^Step 3:/ })).toBeDisabled();
  // The browser's Back does too.
  await page.goBack();
  await expect(name(page)).toHaveValue("zig");
});

test("3 steps on Camel's app, 4 on your own app", async ({ page }) => {
  await page.goto("/new?ui=discord&mock=seeded&fast");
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

  await page.getByRole("button", { name: "Use Camel's app instead" }).click();
  await expectStep(page, 2, 3);
  await expect(radio(page, /^Camel's app/)).toBeChecked();
  await button(page, "Continue").click();
  await expectStep(page, 3, 3);
  await expect(page.getByRole("heading", { name: "Name your bot" })).toBeVisible();
});

test("a name's rules show only when it breaks one, with a one-click fix; pictures your bots use are left out", async ({ page }) => {
  await page.goto("/new?ui=discord&mock=seeded&fast");
  await box(page).fill("Roll dice for our D&D group");
  await button(page, "Continue").click();
  await button(page, "Continue").click();

  // mochi is taken in seeded mode, so it's the next idea; 🎲 🧠 👋 are mochi's, quizzy's and penny's.
  await expect(name(page)).toHaveValue("clatter");
  await expect(page.getByRole("radio", { name: "Picture 💡" })).toBeChecked();
  for (const emoji of ["🎲", "🧠", "👋"]) await expect(page.getByRole("radio", { name: `Picture ${emoji}` })).toHaveCount(0);
  await expect(page.getByText(/lowercase|saved for Camel|already have/)).toHaveCount(0);

  const cases: Array<[string, RegExp, string]> = [
    ["Mochi", /Use lowercase letters, numbers, - or _/, "mochi-2"],
    ["quizzy", /You already have a bot called quizzy\./, "quizzy-2"],
    ["camel", /saved for Camel itself/, "camel-bot"],
  ];
  for (const [typed, problem, fix] of cases) {
    await name(page).fill(typed);
    await expect(page.getByText(problem)).toBeVisible();
    await expect(name(page)).toHaveAttribute("aria-invalid", "true");
    await expect(button(page, /^Create/)).toBeDisabled();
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
  await page.goto("/new?step=name&ui=discord&mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(page).toHaveURL(/\/new$/);
});

test("Back and Continue sit under the step, and stick with a fade only while content scrolls under them", async ({ page }) => {
  await page.goto("/new?ui=discord&mock=seeded&fast");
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
  await page.goto("/?ui=discord&mock=seeded&fast");
  await rail(page).getByRole("link", { name: "Make a new bot" }).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeVisible();
  await page.getByRole("link", { name: "Close" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("heading", { name: "Your bots" })).toBeVisible();
});

test("without the switch, /new is the classic page", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create bot" })).toBeVisible();
  await expect(dots(page)).toHaveCount(0);
});
