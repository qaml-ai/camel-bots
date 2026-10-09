import { expect, test } from "@playwright/test";

test("sign in, describe a bot, try it, add it to Discord, see it live, roll back", async ({ page }) => {
  await page.goto("/?ui=classic&mock=new&fast");

  // Landing → sign in.
  await expect(page.getByRole("heading", { name: /Describe a Discord bot/ })).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Discord" }).click();

  // Home, empty: the describe box is the empty state. A chip fills it.
  await expect(page.getByRole("heading", { name: /what should your first bot do/i })).toBeVisible();
  await page.getByRole("button", { name: "🎲 Dice roller" }).click();
  await expect(page.getByLabel("What should your bot do?")).toHaveValue(/Roll dice/);
  await page.getByRole("button", { name: "Create bot" }).click();

  // Builder: the builder starts on the description, streams its steps, then replies.
  await expect(page).toHaveURL(/\/bots\//);
  const builder = page.getByRole("region", { name: "Builder" });
  await expect(builder.getByText(/Roll dice for our D&D group/)).toBeVisible();
  await expect(builder.getByText(/is ready to try/)).toBeVisible({ timeout: 15_000 });
  await expect(builder.getByRole("button", { name: /Edited bot.ts · Ran 3 checks · Tried \/roll/ })).toBeVisible();

  // Try it: the slash command autocompletes from the draft, and runs.
  const input = page.getByRole("combobox", { name: /Message #try-/ });
  await input.fill("/r");
  await expect(page.getByRole("option", { name: /\/roll/ })).toBeVisible();
  await input.press("Enter");
  await expect(input).toHaveValue("/roll ");
  await input.fill("/roll sides:6");
  await input.press("Enter");
  const preview = page.getByRole("log", { name: /Messages in/ });
  await expect(preview.getByText(/rolled a d6/)).toBeVisible();
  // Buttons are clickable.
  await preview.getByRole("button", { name: /Roll again/ }).first().click();
  await expect(preview.getByText(/clicked Roll again/)).toBeVisible();
  // A failing handler shows the error, with details behind a toggle.
  await input.fill("/roll sides:0");
  await input.press("Enter");
  await expect(preview.getByRole("alert")).toContainText("Your bot hit an error on /roll: TypeError");
  await preview.getByRole("button", { name: "Show details" }).click();
  await expect(preview.getByText(/at command \(bot\.ts/)).toBeVisible();

  // Add to Discord: pick a server, a channel, confirm. That releases the draft and puts it in the channel.
  await page.getByRole("button", { name: "Add to Discord" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Cozy Corner/ }).click();
  await dialog.getByRole("combobox", { name: "Channel" }).click();
  await page.getByRole("option", { name: /general/ }).first().click();
  await dialog.getByRole("button", { name: /Add .* to #general/ }).click();
  await expect(dialog.getByRole("heading", { name: /is live in #general/ })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Open in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000001/910000000000000001");
  await dialog.getByRole("button", { name: "Back to builder" }).click();
  await expect(page.getByRole("button", { name: /Up to date/ })).toBeVisible();

  // Sending to the builder never publishes: the change waits behind "Publish changes".
  await page.getByLabel("Message the builder").fill("Add stats for who's luckiest");
  await page.getByLabel("Message the builder").press("Enter");
  await expect(builder.getByText(/I added/)).toBeVisible({ timeout: 15_000 });
  const publish = page.getByRole("button", { name: /Publish changes/ });
  await expect(publish).toContainText("1");
  await publish.click();
  await expect(page.getByText(/is updated in Discord/)).toBeVisible();

  // Dashboard, then roll back to the first version, with a confirm.
  await page.getByRole("button", { name: "Dashboard" }).click();
  await expect(page.getByRole("tab", { name: "Activity" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("Live in #general").first()).toBeVisible();
  await page.getByRole("tab", { name: "Versions" }).click();
  const versions = page.getByRole("tabpanel", { name: "Versions" });
  await expect(versions.getByRole("listitem").filter({ hasText: "Version 2" }).getByText("Live")).toBeVisible();
  // Version 1's code, then what changed since.
  await versions.getByRole("listitem").filter({ hasText: "Version 1" }).getByRole("button", { name: "Code" }).click();
  const browser = page.getByRole("dialog", { name: "Versions" });
  const detail = browser.getByRole("region", { name: "Version 1" });
  await expect(detail.getByText("export default")).toBeVisible();
  await expect(detail.getByRole("link", { name: "Download" })).toHaveAttribute("href", /.+/);
  await detail.getByRole("radio", { name: "Changes since" }).click();
  await expect(detail.getByText(/Your current code changed 2 files since version 1/)).toBeVisible();
  await expect(detail.getByLabel("added").first()).toBeVisible();
  await page.keyboard.press("Escape");

  // A rollback publishes version 1's code again as version 3, after a confirm; history only grows.
  await versions.getByRole("listitem").filter({ hasText: "Version 1" }).getByRole("button", { name: "Roll back" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("as a new version");
  await page.getByRole("alertdialog").getByRole("button", { name: "Roll back to v1" }).click();
  await expect(page.getByText(/is back on version 1's code, as version 3/)).toBeVisible();
  const third = versions.getByRole("listitem").filter({ hasText: "Version 3" });
  await expect(third.getByText("Live")).toBeVisible();
  await expect(third.getByText("From v1")).toBeVisible();
  await expect(versions.getByRole("listitem")).toHaveCount(3);
});

test("a server without the app goes through the install redirect and comes back to the dialog", async ({ page }) => {
  await page.goto("/bots/bot_penny?ui=classic&mock=seeded&fast");
  await page.getByRole("button", { name: "Add to Discord" }).click();
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Study Hall/ }).click();
  await page.getByRole("button", { name: "Install in Study Hall" }).click();
  await page.getByRole("button", { name: "Authorize" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "Server" })).toContainText("Study Hall");
  await dialog.getByRole("combobox", { name: "Channel" }).click();
  await page.getByRole("option", { name: /homework-help/ }).click();
  await expect(dialog.getByRole("status")).toContainText("camel bots is in Study Hall now");
  await dialog.getByRole("button", { name: "Add penny to #homework-help" }).click();
  await expect(dialog.getByRole("heading", { name: "👋 penny is live in #homework-help" })).toBeVisible();
});

test("live bots publish changes; settings rename and delete", async ({ page }) => {
  await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast");
  await expect(page.getByRole("button", { name: /Up to date/ })).toBeVisible();
  await page.getByLabel("Message the builder").fill("Add a help command");
  await page.getByLabel("Message the builder").press("Enter");
  const publish = page.getByRole("button", { name: /Publish changes/ });
  await expect(publish).toBeVisible({ timeout: 15_000 });
  await expect(publish).toContainText("1");
  await publish.click();
  await expect(page.getByText("mochi is updated in Discord")).toBeVisible();

  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const name = page.getByRole("dialog").getByLabel("Name");
  await name.fill("mochi-two");
  await name.press("Enter");
  await expect(page.getByText("Renamed to mochi-two")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm.getByRole("button", { name: "Delete mochi-two" })).toBeDisabled();
  await confirm.getByLabel(/Type mochi-two/).fill("mochi-two");
  await confirm.getByRole("button", { name: "Delete mochi-two" }).click();
  await expect(page.getByRole("heading", { name: "Your bots" })).toBeVisible();
  await expect(page.getByText("mochi-two")).toHaveCount(0);
});

test("the code viewer is read-only", async ({ page }) => {
  await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Code" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("export default")).toBeVisible();
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(dialog.getByRole("switch")).toHaveCount(0);
});

test("the preview is honest: replies come from the camel app; the bot's name is only in our chrome", async ({ page }) => {
  await page.goto("/bots/bot_mochi?ui=classic&mock=seeded&fast");
  await expect(page.getByText(/Talking to 🎲 mochi/)).toBeVisible();
  const input = page.getByRole("combobox", { name: /Message #try-/ });
  await expect(page.getByText(/Try \/roll/)).toBeVisible();
  await input.fill("/mochi roll sides:6");
  await input.press("Enter");
  const reply = page.getByRole("log").getByRole("article", { name: "camel" });
  await expect(reply).toContainText("APP");
  await expect(reply).toContainText(/rolled a d6/);
  await expect(page.getByRole("log").getByText("used /mochi roll")).toBeVisible();
});

test("redirect states: a failed sign-in, a cancelled install", async ({ page }) => {
  await page.goto("/?ui=classic&mock=new&fast&signinError=access_denied");
  await expect(page.getByRole("alert")).toHaveText("You cancelled on Discord. Sign in whenever you're ready.");

  await page.goto("/bots/bot_penny?ui=classic&mock=seeded&fast");
  await page.getByRole("button", { name: "Add to Discord" }).click();
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Study Hall/ }).click();
  await page.getByRole("button", { name: "Install in Study Hall" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("didn't finish: You cancelled on Discord");
});
