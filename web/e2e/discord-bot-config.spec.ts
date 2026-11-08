import { expect, test } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

test("configuration controls save, hide dependent fields, reset defaults and isolate previews", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = page.getByRole("region", { name: "Configuration", exact: true });
  await expect(config.getByLabel("Enabled", { exact: true })).toBeChecked();
  await config.getByLabel("Greeting", { exact: true }).fill("Welcome back");
  await config.getByLabel("Tone", { exact: true }).selectOption("formal");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("5");
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  const saved = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(saved.values).toMatchObject({ greeting: "Welcome back", tone: "formal", cooldown: 5 });
  await config.getByLabel("Enabled", { exact: true }).uncheck();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveCount(0);
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  await config.getByLabel("Configuration mode").selectOption("preview");
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  await config.getByLabel("Greeting", { exact: true }).fill("Preview greeting");
  await config.getByRole("button", { name: "Save preview settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save preview settings", exact: true })).toBeDisabled();
  await config.getByLabel("Configuration mode").selectOption("live");
  await expect(config.getByLabel("Enabled", { exact: true })).not.toBeChecked();
  await config.getByRole("button", { name: "Reset all settings to defaults", exact: true }).click();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("");
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("alert")).toContainText("Enter a number");
  // Reset must also discard unsaved edits when the server is already at its defaults (same revision).
  const beforeReset = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  await config.getByRole("button", { name: "Reset all settings to defaults", exact: true }).click();
  await expect(config.getByLabel("Cooldown (seconds)", { exact: true })).toHaveValue("30");
  await expect(config.getByRole("alert")).toHaveCount(0);
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  const afterReset = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(afterReset.revision).toBe(beforeReset.revision);
  await page.screenshot({ path: "/tmp/bot-config-settings.png", fullPage: true });
});

test("server settings inherit defaults, isolate overrides and keep separate preview choices", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = page.getByRole("region", { name: "Configuration", exact: true });
  const server = config.getByLabel("Configuration server", { exact: true });
  const mode = config.getByLabel("Configuration mode", { exact: true });
  const greeting = config.getByLabel("Greeting", { exact: true });
  const override = config.getByLabel("Override Greeting for this server", { exact: true });
  const save = config.getByRole("button", { name: "Save settings", exact: true });
  await greeting.fill("Welcome everyone");
  await save.click();
  await expect(save).toBeDisabled();

  await server.selectOption({ label: "Cozy Corner" });
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(greeting).toBeDisabled();
  await expect(config.getByLabel("Owner note", { exact: true })).toHaveCount(0);
  await override.check();
  await greeting.fill("Hello Cozy Corner");
  await save.click();
  await expect(save).toBeDisabled();

  await server.selectOption({ label: "Dice Goblins" });
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(override).not.toBeChecked();
  await override.check();
  await greeting.fill("Hello Dice Goblins");
  await save.click();
  await expect(save).toBeDisabled();
  // Book Club is absent from the owner's usual server list; ownership still grants config access.
  await server.selectOption({ label: "Book Club" });
  await expect(greeting).toHaveValue("Welcome everyone");
  await override.check();
  await greeting.fill("Hello Book Club");
  await save.click();
  await expect(save).toBeDisabled();
  const defaults = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(defaults.values.greeting).toBe("Welcome everyone");
  expect(defaults.guild).toBeNull();
  await expect(config.getByText("These overrides affect only this server. Other servers and DMs keep using bot defaults.", { exact: true })).toBeVisible();

  await server.selectOption({ label: "Cozy Corner" });
  await expect(greeting).toHaveValue("Hello Cozy Corner");
  await config.getByRole("button", { name: "Use bot default for Greeting", exact: true }).click();
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(override).not.toBeChecked();
  await save.click();
  await expect(save).toBeDisabled();
  await server.selectOption({ label: "Bot defaults" });
  await greeting.fill("A new welcome");
  await save.click();
  await expect(save).toBeDisabled();
  await server.selectOption({ label: "Cozy Corner" });
  await expect(greeting).toHaveValue("A new welcome");
  await override.check();
  await greeting.fill("Unsaved greeting");
  await server.selectOption({ label: "Dice Goblins" });
  const discard = page.getByRole("alertdialog", { name: "Discard unsaved settings?", exact: true });
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(server).toHaveValue("900000000000000001");
  await expect(greeting).toHaveValue("Unsaved greeting");
  await mode.selectOption("preview");
  await expect(discard).toBeVisible();
  await discard.getByRole("button", { name: "Discard changes", exact: true }).click();

  await expect(mode).toHaveValue("preview");
  await expect(server).toHaveValue("");
  // The three-server fixture has a made-up preview server, not a guessed live guild.
  await expect(server.locator("option")).toHaveText(["Bot defaults", "Test server"]);
  await server.selectOption({ label: "Test server" });
  await expect(greeting).toHaveValue("Hello!");
  await override.check();
  await greeting.fill("Preview server welcome");
  const savePreview = config.getByRole("button", { name: "Save preview settings", exact: true });
  await savePreview.click();
  await expect(savePreview).toBeDisabled();
  await mode.selectOption("live");
  await expect(server).toHaveValue("900000000000000001");
  await expect(greeting).toHaveValue("A new welcome");
  await expect(override).not.toBeChecked();
  await server.selectOption({ label: "Dice Goblins" });
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  await mode.selectOption("preview");
  await expect(server).toHaveValue("100000000000000000");
  await expect(greeting).toHaveValue("Preview server welcome");
  await page.screenshot({ path: "/tmp/bot-guild-config-settings.png", fullPage: true });
});

test("channel and role pickers, durations and time zones save per server; outside a server an id is pasted and checked", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = page.getByRole("region", { name: "Configuration", exact: true });
  const save = config.getByRole("button", { name: "Save settings", exact: true });
  // Bot defaults: no server, so no channel or role to choose.
  await expect(config.getByText("Channels are chosen per server: choose a server above.").first()).toBeVisible();
  await config.getByLabel("Configuration server", { exact: true }).selectOption({ label: "Cozy Corner" });

  const announce = config.getByRole("listbox", { name: "Choices for Announcement channel", exact: true });
  // Only the kinds it takes: text and announcement channels, not the voice channel or the forum.
  await expect(announce.getByRole("option")).toHaveText([/^The channel the command ran in$/, /^#general/, /^#bot-playground/, /^#memes/, /^#announcementsInfo · announcement$/]);
  await announce.getByRole("option", { name: /#announcements/ }).click();
  const watched = config.getByRole("listbox", { name: "Choices for Watched channels", exact: true });
  await config.getByLabel("Watched channels", { exact: true }).fill("lou");
  await watched.getByRole("option", { name: /#Lounge/ }).click();
  await config.getByLabel("Watched channels", { exact: true }).fill("");
  await watched.getByRole("option", { name: /#memes/ }).click();
  const ping = config.getByRole("listbox", { name: "Choices for Roles to ping", exact: true });
  await ping.getByRole("option", { name: "@Mods" }).click();
  await ping.getByRole("option", { name: "@Regulars" }).click();
  await config.getByLabel("Override Reminder every for this server", { exact: true }).check();
  await config.getByLabel("Reminder every", { exact: true }).fill("2h 30m");
  await expect(config.getByText("Reads as 2h 30m.")).toBeVisible();
  await config.getByLabel("Override Time zone for this server", { exact: true }).check();
  await config.getByLabel("Time zone", { exact: true }).fill("tokyo");
  await save.click();
  await expect(save).toBeDisabled();
  const saved = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi", false, "900000000000000001"));
  expect(saved.values).toMatchObject({ announceChannel: "910000000000000004", watchedChannels: ["910000000000000011", "910000000000000003"], pingRoles: ["915000000000000001", "915000000000000002"], reminderEvery: 9_000_000, zone: "Asia/Tokyo" });
  await expect(config.getByRole("list", { name: "Chosen for Watched channels" }).getByRole("listitem")).toHaveText(["#Lounge", "#memes"]);
  await config.getByRole("button", { name: "Remove #Lounge", exact: true }).click();
  await save.click();
  await expect(save).toBeDisabled();

  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings&mockPickers=outside");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await config.getByLabel("Configuration server", { exact: true }).selectOption({ label: "Cozy Corner" });
  // Outside the server: no list, and a box to paste an id, which the save checks (the mock forgets settings on a reload).
  await expect(config.getByText("Join this server in Discord to browse its channels and roles.", { exact: false }).first()).toBeVisible();
  await expect(config.getByRole("listbox")).toHaveCount(0);
  await config.getByLabel("Helper role", { exact: true }).fill("<@&925000000000000001>");
  await config.getByLabel("Helper role", { exact: true }).locator("xpath=following-sibling::button[1]").click();
  await save.click();
  await expect(config.getByRole("alert")).toContainText("isn't a role of that server");
  await page.screenshot({ path: "/tmp/bot-config-pickers.png", fullPage: true });
});
