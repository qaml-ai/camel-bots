import { expect, test, type Page } from "@playwright/test";

/**
 * The front door: `/` signed out (src/pages/discord/front-door.tsx), for people who saw a camel bot and got curious.
 * Every other page signed out keeps the plain sign-in page. What the real client sends is in
 * e2e/production/front-door.spec.ts.
 */

const HEADLINE = "Saw a bot made with camelAI? Make your own.";
const signIn = (page: Page) => page.getByRole("button", { name: "Sign in with Discord" });
const dialog = (page: Page) => page.getByRole("alertdialog", { name: "Our Terms and Privacy Policy" });
/** What the front door counted (the mock keeps it in sessionStorage). */
const counted = (page: Page) => page.evaluate(() => JSON.parse(window.sessionStorage.getItem("camel-bots:mock:front-door") ?? "[]") as string[]);

test("signed out, / is the front door, and every other page the plain sign-in page", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await expect(page.getByRole("heading", { level: 1, name: HEADLINE })).toBeVisible();
  await expect(page.getByText("You're signed out.")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  // The Terms line, with both links, and the camelAI Discord.
  const line = page.getByText("By signing in, you agree to our Terms and Privacy Policy.");
  await expect(line.getByRole("link", { name: "Terms", exact: true })).toHaveAttribute("href", "https://camelai.com/bot/terms");
  await expect(line.getByRole("link", { name: "Privacy Policy", exact: true })).toHaveAttribute("href", "https://camelai.com/bot/privacy");
  await expect(page.getByRole("link", { name: "camelAI Discord" })).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect.poll(() => counted(page)).toEqual(["view"]);

  for (const path of ["/new?fast", "/bots/bot_mochi?fast", "/apps/new?fast"]) {
    await page.goto(path);
    await expect(page.getByText("You're signed out.")).toBeVisible();
    await expect(signIn(page)).toBeVisible();
    await expect(page.getByRole("heading", { name: HEADLINE })).toHaveCount(0);
  }
  // Those aren't front door views.
  expect(await counted(page)).toEqual(["view"]);
});

test("it says why the last sign-in didn't finish", async ({ page }) => {
  await page.goto("/?mock=new&fast&signinError=signin_cancelled");
  await expect(page.getByRole("heading", { name: HEADLINE })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("You cancelled on Discord. Sign in whenever you're ready.");
  await page.goto("/?mock=new&fast&signinError=signin_expired");
  await expect(page.getByRole("alert")).toHaveText("Signing in with Discord didn't finish. Try again.");
});

test("Sign in with Discord agrees to the Terms, and a new person lands in the create flow at its first step", { tag: "@smoke" }, async ({ page }) => {
  // An account the Terms dialog would ask: signing in here agrees, as the line under the button says.
  await page.goto("/?mock=new&fast&mockTerms=ask");
  await signIn(page).click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Steps" })).toContainText("Step 1 of 3");
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);
  expect(await counted(page)).toEqual(["view", "sign_in"]);
});

test("after signing out: the front door, with Sign in with Discord focused, and no view counted; signing in goes home", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: HEADLINE })).toBeVisible();
  await expect(signIn(page)).toBeFocused();
  await signIn(page).click();
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);
  expect(await counted(page)).toEqual(["sign_in"]);
});
