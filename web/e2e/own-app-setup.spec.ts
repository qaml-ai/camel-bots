import { expect, test, type Page } from "@playwright/test";
import { authorize, type MockWindow } from "./mock-discord";

/**
 * Setting up your own Discord app, guided (web/src/components/discord/own-app-setup.tsx): `/apps/new`, where
 * camel-builder sends someone for a separate @name, and camel-builder's token card in the chat.
 */

const token = (page: Page) => page.getByLabel("Bot token");
const checks = (page: Page) => page.locator("[data-slot=app-checks]");
const row = (page: Page, id: string) => checks(page).locator(`[data-check=${id}]`);
const SECRET = "mockSecretPartOfTheTokenDoNotU";
const tokenFor = (id: string, secret = SECRET) => `${Buffer.from(id).toString("base64").replace(/=+$/, "")}.GmOcK1.${secret}`;
const apps = (page: Page) => page.evaluate(() => (window as unknown as MockWindow).api.apps());

test("/apps/new: each click on Discord's site, the token checked, both intents on in one click, then added to a server", async ({ page, context }) => {
  await page.goto("/apps/new?mock=seeded&fast&name=Mochi");
  await expect(page.getByRole("heading", { name: "Set up your own Discord app" })).toBeFocused();
  await expect(page.getByRole("listitem").filter({ hasText: /^Name it Mochi/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy name" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Click Reset Token, then Yes, do it!/ })).toBeVisible();
  await expect(page.getByText(/leave\s+Public\s+Bot\s+on\s+and\s+Requires\s+OAuth2\s+Code\s+Grant\s+off/)).toBeVisible();

  // A reset token says what to do; nothing is connected.
  await token(page).fill(tokenFor("1300000000000000042", "thisOneWasResetLongAgoSoNope"));
  await expect(page.getByText("Discord didn't accept that token.", { exact: false })).toBeVisible();
  expect(await apps(page)).toEqual([]);

  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(page.locator("[data-slot=found-app]")).toBeVisible();
  const name = (await page.locator("[data-slot=found-app] strong").textContent())!;
  expect((await apps(page)).map((app) => app.id)).toEqual(["1300000000000000042"]);
  expect(await page.content()).not.toContain(SECRET);

  // Token and endpoint done; both intents off on a new app; Presence only for a bot that reads statuses; not in a server yet.
  await expect(checks(page)).toContainText("3 of 6 set up");
  await expect(row(page, "presence")).toContainText("Only for a bot that reads members' statuses");
  await expect(row(page, "message-content")).toHaveAttribute("data-state", "todo");
  await expect(row(page, "server-members")).toHaveAttribute("data-state", "todo");
  await page.getByRole("button", { name: "Turn both on" }).click();
  await expect(row(page, "message-content")).toHaveAttribute("data-state", "ok");
  await expect(row(page, "server-members")).toHaveAttribute("data-state", "ok");
  await expect(checks(page)).toContainText("5 of 6 set up");
  expect((await apps(page)).map((app) => [app.messageContent, app.serverMembers])).toEqual([[true, true]]);

  // Add to server: Discord's screen in a new tab, watched until the bot is there.
  const add = row(page, "servers").getByRole("link", { name: /^Add to server/ });
  await expect(add).toHaveAttribute("target", "_blank");
  await expect(add).toHaveAttribute("href", /app=1300000000000000042/);
  const popup = context.waitForEvent("page");
  await add.click();
  await expect(row(page, "servers").locator("[data-slot=waiting]")).toHaveText("Waiting for Discord…");
  await authorize(await popup);
  await expect(row(page, "servers")).toHaveAttribute("data-state", "ok", { timeout: 10_000 });
  await expect(row(page, "servers")).toContainText(`${name} is in 1 server.`);
  await expect(checks(page)).toContainText("Everything's set up");
  await expect(page.getByText(`Next, tell camel-builder which bot runs on ${name}`)).toBeVisible();
});

test("/apps/new: an app connected already is checked and finished, with Check again", async ({ page }) => {
  await page.goto("/apps/new?mock=free-app&fast&app=1300000000000000101");
  await expect(page.locator("[data-slot=found-app]")).toContainText("Marble");
  await expect(page.getByLabel("Bot token")).toHaveCount(0);
  await expect(row(page, "message-content")).toBeVisible();
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(row(page, "token")).toHaveAttribute("data-state", "ok");
});

test("camel-builder's token card: the steps for someone with no app yet, then the live checks", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  const box = page.getByRole("combobox", { name: "Message camel-builder" });
  await box.fill("@mochi I want it on my own app");
  await box.press("Enter");
  const steps = page.getByRole("button", { name: "Step by step on Discord's developer site" });
  await expect(steps).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("listitem").filter({ hasText: /^Click New Application/ })).toBeVisible();
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(page.getByText(/^Connected: /)).toBeVisible();
  await expect(checks(page)).toContainText("3 of 6 set up");
  await row(page, "message-content").getByRole("button", { name: "Turn on" }).click();
  await expect(row(page, "message-content")).toHaveAttribute("data-state", "ok");
  expect(await page.content()).not.toContain(SECRET);
});
