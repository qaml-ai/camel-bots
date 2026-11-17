import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** New bots require an owned app. Detailed app/profile cases live in discord-create-own.spec.ts. */
const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const dots = (page: Page) => page.getByRole("navigation", { name: "Steps" });
const box = (page: Page) => page.getByRole("textbox", { name: "What should your bot do?" });
const name = (page: Page) => page.getByRole("textbox", { name: "Name" });
const button = (page: Page, label: string | RegExp) => page.getByRole("button", { name: label, exact: typeof label === "string" });
const radio = (page: Page, label: RegExp) => page.getByRole("radio", { name: label });
const serverNames = (page: Page) => page.evaluate(async () => ((await (window as unknown as MockWindow).api.bots()).map(bot => bot.name).sort()));
async function expectStep(page: Page, at: number, of: number) {
  await expect(dots(page)).toContainText(`Step ${at} of ${of}`);
  await expect(dots(page).getByRole("button")).toHaveCount(of);
  await expect(dots(page).getByRole("button", { name: new RegExp(`^Step ${at}:`) })).toHaveAttribute("aria-current", "step");
}
async function connect(page: Page) {
  await page.getByLabel("Bot token").fill(`${Buffer.from("1300000000000000042").toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`);
  await expect(page.locator("[data-slot=found-app]")).toBeVisible();
}
test("a brand-new user connects their own app before Create starts the build", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(rail(page)).toBeHidden();
  await expectStep(page, 1, 4);
  await expect(button(page, "Continue")).toBeDisabled();
  await button(page, "Dice roller").click();
  await button(page, "Continue").click();
  await expect(page.getByRole("heading", { name: "Your bot, your Discord app" })).toBeVisible();
  await expectStep(page, 2, 4);
  await expect(radio(page, /^Your own app/)).toBeChecked();
  await expect(radio(page, /^Camel's app/)).toHaveCount(0);
  await button(page, "Continue").click();
  await expectStep(page, 3, 4);
  await expect(button(page, "Continue")).toBeDisabled();
  await expect(button(page, "Use Camel's app instead")).toHaveCount(0);
  const appId = "1300000000000000042";
  await page.getByLabel("Bot token").fill(`${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`);
  await expect(page.locator("[data-slot=found-app]")).toBeVisible();
  await button(page, "Continue").click();
  await expectStep(page, 4, 4);
  await name(page).fill("Mochi");
  expect(await serverNames(page)).toEqual([]);
  await button(page, "Create Mochi").click();
  await expect(page).toHaveURL(/\/$/);
  expect(await serverNames(page)).toEqual(["mochi"]);
  const asked = page.getByRole("article", { name: "Rowan" });
  await expect(asked).toHaveCount(1);
  await expect(asked).toContainText("@mochi Roll dice for our D&D group, with a button to roll again");
  await expect(page.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
  const apps = await page.evaluate(async () => (window as unknown as MockWindow).api.apps());
  expect(apps.find(app => app.id === appId)?.botId).toBeTruthy();
  expect(await page.content()).not.toContain("mockSecretPartOfTheTokenDoNotU");
  await page.reload();
  await expect(asked).toHaveCount(1);
});

test("the voice chat bot idea is marked New until 2026-11-17, then the badge goes by itself", async ({ page }) => {
  const ideas = page.getByRole("group", { name: "Or start from an idea:" });
  // The last minute before: a NEW pill, and "(new)" for screen readers.
  await page.clock.setFixedTime(new Date("2026-11-16T23:59:00Z"));
  await page.goto("/new?mock=seeded&fast");
  await expect(ideas.getByRole("button").filter({ hasText: "Voice chat bot" })).toHaveAccessibleName("Voice chat bot (new)");
  const pill = ideas.getByText("New", { exact: true });
  await expect(pill).toHaveCount(1);
  await expect(pill).toBeVisible();
  await expect(pill).toHaveCSS("text-transform", "uppercase");
  await expect(pill).toHaveCSS("animation-name", "none");
  await button(page, "Voice chat bot (new)").click();
  await expect(box(page)).toHaveValue("A voice chat bot that joins our voice channel and answers out loud when someone says its name");

  // From 2026-11-17 (UTC): the same idea, with no badge.
  await page.clock.setFixedTime(new Date("2026-11-17T00:00:00Z"));
  await page.reload();
  await expect(ideas.getByRole("button").filter({ hasText: "Voice chat bot" })).toHaveAccessibleName("Voice chat bot");
  await expect(ideas.getByRole("button").filter({ hasText: "Voice chat bot" })).toHaveText("🎙️ Voice chat bot");
  await expect(pill).toHaveCount(0);
});

test("an address past what's filled in starts at the first step", async ({ page }) => {
  await page.goto("/new?step=name&mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(page).toHaveURL(/\/new$/);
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

test("Back and step dots retain the description and connected application", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Roll dice for my group, called Ziggy");
  await box(page).press("Enter");
  await expectStep(page, 2, 4);
  await button(page, "Back").click();
  await expect(box(page)).toHaveValue("Roll dice for my group, called Ziggy");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await connect(page);
  await button(page, "Continue").click();
  await name(page).fill("Ziggy");
  await button(page, "Back").click();
  await expectStep(page, 3, 4);
  await expect(page.locator("[data-slot=found-app]")).toBeVisible();
  await button(page, "Continue").click();
  await expect(name(page)).toHaveValue("Ziggy");
  await dots(page).getByRole("button", { name: /^Step 1:/ }).click();
  await expect(box(page)).toHaveValue("Roll dice for my group, called Ziggy");
  await expect(radio(page, /^Camel's app/)).toHaveCount(0);
});

test("four steps always require an app, including Back and browser history", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await expectStep(page, 1, 4);
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await expectStep(page, 2, 4);
  await expect(radio(page, /^Your own app/)).toBeChecked();
  await button(page, "Continue").click();
  await expectStep(page, 3, 4);
  await expect(button(page, "Continue")).toBeDisabled();
  await expect(button(page, "Use Camel's app instead")).toHaveCount(0);
  await page.goBack();
  await expectStep(page, 2, 4);
  await page.goForward();
  await expectStep(page, 3, 4);
  await expect(button(page, "Continue")).toBeDisabled();
  expect(await serverNames(page)).toEqual(["mochi", "penny", "quizzy"]);
});

test("double clicks do not skip setup or create the bot twice", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Post a trivia question when asked");
  await button(page, "Continue").dblclick();
  await expectStep(page, 2, 4);
  await button(page, "Continue").dblclick();
  await expectStep(page, 3, 4);
  await expect(button(page, "Continue")).toBeDisabled();
  await connect(page);
  await button(page, "Continue").dblclick();
  await expectStep(page, 4, 4);
  await name(page).fill("Brainy");
  await button(page, "Create Brainy").dblclick();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await serverNames(page)).toEqual(["brainy", "mochi", "penny", "quizzy"]);
});
