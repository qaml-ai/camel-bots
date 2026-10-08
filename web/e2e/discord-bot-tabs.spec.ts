import { expect, test, type Page } from "@playwright/test";

/** The Discord-style bot page's Versions, Channels and Settings tabs, and the Switch app picker (?ui=discord). */

const token = (appId: string) => `${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`;
const open = async (page: Page, bot: string, scenario: string, tab: string) => {
  await page.goto(`/bots/${bot}?ui=discord&mock=${scenario}&fast`);
  await page.getByRole("tab", { name: tab }).click();
  return page.getByRole("tabpanel");
};
const picker = (page: Page, bot: string) => page.getByRole("dialog", { name: `Switch ${bot}'s app` });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("Versions: roll back to an older one after a confirm", async ({ page }) => {
  const panel = await open(page, "bot_quizzy", "seeded", "Versions");
  const rows = panel.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Version 3Live");
  await expect(rows.nth(0)).toContainText("/quizzy trivia, /quizzy score, /quizzy help");
  // The first predates kept code: nothing to roll back to.
  await expect(rows.nth(2).getByRole("button")).toHaveCount(0);

  await rows.nth(1).getByRole("button", { name: "Roll back" }).click();
  const confirm = page.getByRole("group", { name: "Roll back to version 2?" });
  await expect(confirm).toContainText("Discord switches to version 2's code now, as a new version. Saved data stays.");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toHaveCount(0);

  await rows.nth(1).getByRole("button", { name: "Roll back" }).click();
  await confirm.getByRole("button", { name: "Roll back" }).click();
  await expect(page.getByText("quizzy is back on version 2's code, as version 4")).toBeVisible();
  await expect(rows.nth(0)).toContainText("Version 4Live");
  await expect(rows.nth(0)).toContainText("from version 2's code");
});

test("Versions: publish a newer one", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Versions");
  const newer = panel.getByRole("listitem").filter({ hasText: "Version 2" });
  await expect(newer).toContainText("Not published");
  await expect(panel.getByRole("listitem").filter({ hasText: "Version 1" })).toContainText("Live");
  await newer.getByRole("button", { name: "Publish" }).click();
  await expect(page.getByText("juniper is updated in Discord")).toBeVisible();
  await expect(newer).toContainText("Version 2Live");
});

test("Channels: open one in Discord, take it out of one, add one, and how people use it", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "seeded", "Channels");
  const row = panel.getByRole("listitem").filter({ hasText: "#dice-tower" });
  await expect(row).toContainText("Dice Goblins");
  await expect(row.getByRole("link", { name: /Open in Discord/ })).toHaveAttribute("href", "https://discord.com/channels/900000000000000002/920000000000000002");
  const how = panel.getByRole("region", { name: "How people use it" });
  await expect(how).toContainText("/mochi roll");
  await expect(how).toContainText("mochi, roll");
  await expect(how).toContainText("or reply to one of its messages");

  await panel.getByRole("button", { name: "Add a channel" }).click();
  await expect(page.getByRole("dialog", { name: "Add mochi to another channel" })).toBeVisible();
  await page.keyboard.press("Escape");

  await row.getByRole("button", { name: "Remove from #dice-tower" }).click();
  await expect(page.getByText("mochi left #dice-tower")).toBeVisible();
  await expect(panel).toContainText("mochi isn't in any channel right now.");
  await expect(how).toHaveCount(0);
});

test("Channels on its own app: top-level commands, a mention, and the app's name with a comma", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Channels");
  const how = panel.getByRole("region", { name: "How people use it" });
  await expect(how.locator("code")).toHaveText(["/welcome", "@Juniper welcome", "Juniper, welcome"]);
  await expect(how).not.toContainText("/juniper");
});

test("Settings on Camel's app: its app, name, picture, and pause, download or delete", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "seeded", "Settings");
  await expect(panel).toContainText("Camel's app. Replies as camel, with /mochi roll.");
  await expect(panel.getByRole("button", { name: /^More for/ })).toHaveCount(0);

  // Name: Save only once it changed; the rules only when one is broken.
  const name = panel.getByLabel("Name");
  await expect(panel.getByRole("button", { name: "Save" })).toHaveCount(0);
  await name.fill("quizzy");
  await expect(panel.getByRole("alert")).toHaveText("You already have a bot called quizzy.");
  await expect(panel.getByRole("button", { name: "Save" })).toBeDisabled();
  await name.fill("Help");
  await expect(panel.getByRole("alert")).toHaveText("help is one of Camel's own words. Pick another name.");
  await name.fill("Mochi Two");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel).toContainText("People use /mochi-two roll.");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Renamed to mochi-two")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "mochi-two" })).toBeVisible();

  // Picture: saves on click.
  await panel.getByRole("radio", { name: "🧠" }).click();
  await expect(panel.getByRole("radio", { name: "🧠" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^mochi-two,/ })).toHaveText("🧠");

  // Pause, download or delete.
  await panel.getByRole("button", { name: "Pause, download or delete" }).click();
  await expect(panel.getByRole("link", { name: "Download" })).toHaveAttribute("download", "mochi-two.sqlite");
  await panel.getByRole("switch", { name: "Pause" }).click();
  await expect(page.getByText("mochi-two is paused", { exact: true })).toBeVisible();
  await expect(page.getByText("mochi-two is paused. It ignores messages and commands until you resume it.")).toBeVisible();

  await panel.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete mochi-two?" });
  await expect(dialog.getByRole("link", { name: "Download a copy first" })).toHaveAttribute("download", "mochi-two.sqlite");
  const remove = dialog.getByRole("button", { name: "Delete mochi-two" });
  await expect(remove).toBeDisabled();
  await dialog.getByLabel(/Type mochi-two/).fill("mochi-two");
  await remove.click();
  await expect(page.getByText("mochi-two is deleted")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^mochi-two,/ })).toHaveCount(0);
});

test("Settings on its own app: the ⋯ menu, Message Content, a name and picture in Discord, more profile options", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Settings");
  await expect(panel).toContainText("Your app. Replies as Juniper, with /welcome.");

  // ⋯: Update from Discord, Paste a new token, Open Discord's developer site.
  await panel.getByRole("button", { name: "More for Juniper" }).click();
  await expect(page.getByRole("menuitem", { name: /Open Discord's developer site/ })).toHaveAttribute("href", "https://discord.com/developers/applications/1300000000000000099/bot");
  await page.getByRole("menuitem", { name: "Update from Discord" }).click();
  await expect(panel.getByText("Up to date with Discord.")).toBeVisible();
  await panel.getByRole("button", { name: "More for Juniper" }).click();
  await page.getByRole("menuitem", { name: "Paste a new token" }).click();
  await panel.getByLabel("Bot token").fill(token("1300000000000000099"));
  await expect(page.getByText("New token saved for Juniper")).toBeVisible();
  await expect(panel.getByLabel("Bot token")).toHaveCount(0);

  // A welcome bot reads ordinary messages: Message Content matters, and it's off.
  await expect(panel).toContainText("Message Content is off, so Juniper only reads messages that mention it, reply to it, or are DMs.");
  await panel.getByRole("button", { name: "Turn it on" }).click();
  await expect(page.getByText("Message Content is on for Juniper")).toBeVisible();
  await expect(panel.getByText(/Message Content is off/)).toHaveCount(0);

  // Its name is its app's, changed in Discord too; the bot's name follows. Discord allows about two an hour.
  const name = panel.getByLabel("Name");
  await name.fill("Juniper Two");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Renamed to Juniper Two, in Discord too")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "juniper-two" })).toBeVisible();
  await name.fill("Juniper Three");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Renamed to Juniper Three, in Discord too")).toBeVisible();
  await name.fill("Juniper Four");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByRole("alert")).toContainText(/Try again in \d+ minutes?/);

  // A picture, uploaded to Discord.
  await panel.locator("input[type=file]").setInputFiles({ name: "juniper.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByText("Juniper Three's picture is updated in Discord")).toBeVisible();

  // About me and custom status, one click away.
  await panel.getByRole("button", { name: "More profile options" }).click();
  await expect(panel.getByRole("button", { name: "Save to Discord" })).toHaveCount(0);
  await panel.getByLabel("About me").fill("I welcome people.");
  await panel.getByLabel("Custom status").fill("👋 Saying hi");
  await panel.getByRole("button", { name: "Save to Discord" }).click();
  await expect(page.getByText("Juniper Three's profile is updated in Discord")).toBeVisible();
});

test("Settings while its app needs a new token: its name and picture wait", async ({ page }) => {
  const panel = await open(page, "bot_pebble", "problems", "Settings");
  await expect(panel.getByLabel("Name")).toBeDisabled();
  await expect(panel.getByText("You can change it once Discord accepts its token again.").first()).toBeVisible();
  await expect(panel.getByRole("button", { name: "Upload a picture" })).toBeDisabled();
  await expect(panel).toContainText("Needs a new token");
});

test("Switch app: the picker opens on the app it uses now, and Continue waits for another", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "mochi");
  await expect(dialog.getByText("Which Discord app should mochi use?")).toBeVisible();
  const camel = dialog.getByRole("radio", { name: /^Camel's app/ });
  await expect(camel).toHaveAttribute("aria-checked", "true");
  await expect(camel).toContainText("Now");
  const continueButton = dialog.getByRole("button", { name: "Continue" });
  await expect(continueButton).toBeDisabled();
  // One app runs one bot; a turned-off app can't be picked; at five apps there's no room for another.
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toContainText("Used by your juniper bot. One app runs one bot.");
  await expect(dialog.getByRole("radio", { name: /^Waffles/ })).toBeDisabled();
  const another = dialog.getByRole("radio", { name: /^Connect another app/ });
  await expect(another).toBeDisabled();
  await expect(another).toContainText("You have 5 apps, the most one account can have. Disconnect one you don't use first.");

  // Disconnect an unused one, asked in place; the footer waits meanwhile.
  await dialog.getByRole("radio", { name: /^Biscuit/ }).click();
  await expect(continueButton).toBeEnabled();
  await dialog.getByRole("button", { name: "Disconnect Biscuit…" }).click();
  const sure = dialog.getByRole("group", { name: "Disconnect Biscuit?" });
  await expect(sure).toContainText("Its commands are cleared. You can connect it again with its token.");
  await expect(continueButton).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await sure.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /^Biscuit/ })).toHaveCount(0);
  await expect(camel).toHaveAttribute("aria-checked", "true");
  await expect(another).toBeEnabled();

  // An app that needs a new token takes it right in its row, then it can be picked.
  await dialog.getByRole("radio", { name: /^Sprocket/ }).click();
  await expect(continueButton).toBeDisabled();
  await dialog.getByLabel("Bot token").fill(token("1300000000000000066"));
  await expect(dialog.getByRole("radio", { name: /^Sprocket/ })).not.toContainText("Needs a new token");
  await expect(continueButton).toBeEnabled();

  // Connect another app: the current connect dialog, for now.
  await another.click();
  await continueButton.click();
  await expect(page.getByRole("dialog", { name: "Use your own Discord app" })).toBeVisible();
});

test("Switch app: confirm what changes, switch, then add its app to its servers", async ({ page, context }) => {
  const panel = await open(page, "bot_mochi", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "mochi");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByText("Switch mochi to Pebble?")).toBeVisible();
  const changes = dialog.getByRole("listitem");
  await expect(changes.nth(0)).toContainText("mochi will be renamed pebble");
  await expect(changes.nth(1)).toHaveText("Replies come from Pebble instead of camel.");
  await expect(changes.nth(2)).toHaveText("Commands change from /mochi roll to /roll.");
  await expect(changes.nth(3)).toHaveText("It keeps its channels. Pebble isn't in Dice Goblins yet: you'll add it next.");
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();

  await expect(dialog.getByText("Done. It now uses its own Discord app, so it's called pebble. It keeps its channels.")).toBeVisible();
  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
  const popup = context.waitForEvent("page");
  await dialog.getByRole("link", { name: /^Add to server/ }).click();
  await (await popup).getByRole("button", { name: "Authorize" }).click();
  await expect(dialog.getByText("Added")).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(panel).toContainText("Your app. Replies as Pebble, with /roll.");
  await expect(page.getByRole("heading", { level: 2, name: "pebble" })).toBeVisible();
});

test("Switch app back to Camel's app: it keeps its name, and its old app is free to disconnect", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "juniper");
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toContainText("This bot's own app. Replies as Juniper, with /welcome.");
  await dialog.getByRole("radio", { name: /^Camel's app/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByText(/will be renamed/)).toHaveCount(0);
  await expect(dialog.getByText("Commands change from /welcome to /juniper welcome.")).toBeVisible();
  await expect(dialog.getByText("Its old Discord app stays connected, free for another bot.")).toBeVisible();
  await dialog.getByRole("button", { name: "Switch to Camel's app" }).click();
  await expect(dialog.getByText("Done. It now uses Camel's app. It keeps its channels.")).toBeVisible();
  await expect(dialog.getByText("Its old Discord app, Juniper, is free now.")).toBeVisible();
  await dialog.getByRole("button", { name: "Disconnect Juniper…" }).click();
  await dialog.getByRole("group", { name: "Disconnect Juniper?" }).getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByText("Juniper is disconnected.")).toBeVisible();
});

test("Switch app: what Discord says when a switch doesn't go through, in plain words", async ({ page }) => {
  await page.goto("/bots/bot_mochi?ui=discord&mock=apps&fast&fail=switch");
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "mochi");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("Discord didn't take the bot's commands: Missing Access. Move it there again to retry.");
  // Again works.
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();
  await expect(dialog.getByText(/^Done\./)).toBeVisible();
});
