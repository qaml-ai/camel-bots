import { expect, test, type Page } from "@playwright/test";

/**
 * A bot token camel-builder asked for in a Discord DM, on its own page (`/connect/<id>`, where the DM's Add the bot
 * token button goes), on a phone: never pasted into Discord.
 */

const token = (page: Page) => page.getByLabel("Bot token");
const SECRET = "mockSecretPartOfTheTokenDoNotU";
const tokenFor = (id: string, secret = SECRET) => `${Buffer.from(id).toString("base64").replace(/=+$/, "")}.GmOcK1.${secret}`;

test("the token page: the steps, a refused token said, then connected and camel-builder told", async ({ page }) => {
  await page.goto("/connect/t1?mock=dm-token&fast");
  await expect(page.getByRole("heading", { name: "Connect penny's Discord app" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Step by step on Discord's developer site" })).toHaveAttribute("aria-expanded", "true");
  await token(page).fill(tokenFor("1300000000000000042", "thisOneWasResetLongAgoSoNope"));
  await expect(page.getByText("Discord didn't accept that token.", { exact: false })).toBeVisible();
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(page.getByText(/^Connected: \S+/)).toBeVisible();
  await expect(page.getByRole("status")).toContainText("camel-builder never saw it.");
  await expect(page.getByRole("status")).toContainText("You can go back to Discord.");
  await expect(page.locator("[data-slot=app-checks]")).toBeVisible();
  expect(await page.content()).not.toContain(SECRET);
  // No sideways scroll on a phone.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // Opened again (the same mock state: no `mock=`, which would seed it again), it says the token is in.
  await page.goto("/connect/t1?fast");
  await expect(page.getByRole("status")).toHaveText("A token was added for this already. You can go back to Discord.");
  await expect(token(page)).toHaveCount(0);
});

test("the token page: when the server couldn't tell camel-builder, it says how to", async ({ page }) => {
  await page.goto("/connect/t1?mock=dm-token&fast&mockAnswer=fail");
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(page.getByRole("status")).toContainText("camel-builder didn't hear it yet. Open camel-builder and click Tell camel-builder.");
});

test("the token page: a request that isn't there says so, with the way back", async ({ page }) => {
  await page.goto("/connect/nope?mock=dm-token&fast");
  await expect(page.getByRole("alert")).toHaveText("This request isn't on this account. Sign in with the Discord account you talk to camelBot from, or ask camel-builder again.");
  await expect(page.getByText("Nothing here")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open camel-builder" })).toBeVisible();
});
