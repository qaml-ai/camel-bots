import { expect, test } from "@playwright/test";
import { authorize } from "./mock-discord";

const TOKEN = "MTMwMDAwMDAwMDAwMDAwMDA0Mg.GmOcK1.mockSecretPartOfTheTokenDoNotU";

test("a live bot moves to its own Discord app, joins its server, gets a new profile, and moves back", async ({ page, context }) => {
  await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast&tab=dashboard");
  await page.getByRole("tab", { name: "Discord app" }).click();
  await expect(page.getByRole("heading", { name: /mochi is part of camel bots/ })).toBeVisible();
  await page.getByRole("button", { name: "Use your own Discord app" }).click();

  const dialog = page.getByRole("dialog", { name: "Use your own Discord app" });
  const token = dialog.getByLabel("Bot token");
  // A bad token is refused as you type, with what to do.
  await token.fill("not-a-token-but-long-enough-to-check");
  await expect(dialog.getByText(/doesn't look like a bot token/)).toBeVisible();
  await token.fill(TOKEN);
  await expect(dialog.getByLabel("Token works")).toBeVisible();
  await expect(dialog.getByText(/Message Content.*intent is off/)).toBeVisible();
  await dialog.getByRole("button", { name: /^Connect .* and move mochi$/ }).click();

  // Step 4: its servers. mochi's server doesn't have the app yet: add it on (pretend) Discord, in a new tab.
  const servers = dialog.getByRole("list", { name: /Servers for/ });
  const row = servers.getByRole("listitem").filter({ hasText: "Dice Goblins" });
  const popup = context.waitForEvent("page");
  await row.getByRole("button", { name: "Add to server" }).click();
  const discord = await popup;
  await authorize(discord);
  await expect(row.getByText("Added")).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "Done" }).click();

  // Its name now follows the app's (Nimbus): nimbus. Its profile: edit and save; the preview follows the form, and the
  // bot takes the new name.
  await expect(page.getByRole("region", { name: "nimbus's Discord app" })).toBeVisible();
  const editor = page.getByRole("region", { name: /'s Discord app$/ });
  await expect(editor.getByText(/can't read messages in its channels/)).toBeVisible();
  await editor.getByRole("button", { name: "Turn it on" }).click();
  await expect(editor.getByText(/can't read messages in its channels/)).toBeHidden();
  await editor.getByLabel("Name", { exact: true }).fill("Mochi Dice");
  await editor.getByLabel("Custom status").fill("Rolling for initiative");
  await editor.getByLabel("About me").fill("I roll dice.");
  const preview = editor.getByRole("figure", { name: "Mochi Dice on Discord" });
  await expect(preview.getByText("Rolling for initiative")).toBeVisible();
  await editor.getByRole("button", { name: "Save to Discord" }).click();
  await expect(page.getByText("Mochi Dice is updated on Discord")).toBeVisible();
  await expect(page.getByRole("region", { name: "mochi-dice's Discord app" })).toBeVisible();
  await expect(editor.getByRole("button", { name: "Save to Discord" })).toBeDisabled();
  await editor.getByRole("button", { name: /Connection details/ }).click();
  await expect(editor.getByText("1300000000000000042").first()).toBeVisible();

  // Back to camel bots; the app stays connected and can be picked again.
  await editor.getByRole("button", { name: "Move back" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Move back" }).click();
  await expect(page.getByText("mochi-dice is back in camel bots")).toBeVisible();
  await expect(page.getByRole("button", { name: "Use Mochi Dice" })).toBeVisible();
});
