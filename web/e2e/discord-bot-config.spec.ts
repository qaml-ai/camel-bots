import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** Picks a choice in one of the app's drop-downs (components/discord/controls.tsx): its field, then the line. */
async function choose(select: Locator, name: string) {
  await select.click();
  await select.page().getByRole("listbox").getByRole("option", { name, exact: true }).click();
}

/** Settings → Configuration: one row on the tab, which opens the settings in their window. */
const row = (page: Page) => page.getByRole("tabpanel").getByRole("button", { name: "Configuration", exact: true });
async function openConfig(page: Page) {
  await row(page).click();
  const config = page.getByRole("dialog", { name: "Configuration", exact: true });
  await expect(config).toBeVisible();
  return config;
}

test("configuration saves through the unsaved changes bar, hides dependent fields, resets defaults and isolates previews", { tag: "@smoke" }, async ({ page }) => {
  // `mockDraft=changed`: mochi's draft has changes not yet live, so "Values for" shows.
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&mockDraft=changed");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  // One row on the tab, with how many settings there are.
  await expect(row(page)).toHaveAccessibleDescription("11 settings");
  const config = await openConfig(page);
  const save = config.getByRole("button", { name: "Save changes", exact: true });
  // Nothing changed: no bar, so no Save.
  await expect(save).toHaveCount(0);
  await expect(config.getByLabel("Enabled", { exact: true })).toBeChecked();
  await config.getByLabel("Greeting", { exact: true }).fill("Welcome back");
  await choose(config.getByLabel("Tone", { exact: true }), "Formal");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("5");
  await expect(config.getByText("You have unsaved changes.", { exact: true })).toBeVisible();
  await save.click();
  await expect(save).toHaveCount(0);
  const saved = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(saved.values).toMatchObject({ greeting: "Welcome back", tone: "formal", cooldown: 5 });
  // Typed back to what is saved, nothing is unsaved: the bar goes.
  await config.getByLabel("Greeting", { exact: true }).fill("Welcome back!");
  await expect(save).toBeVisible();
  await config.getByLabel("Greeting", { exact: true }).fill("Welcome back");
  await expect(save).toHaveCount(0);
  // Closed with nothing unsaved, the row counts what differs from the defaults.
  await page.keyboard.press("Escape");
  await expect(config).toHaveCount(0);
  await expect(row(page)).toBeFocused();
  await expect(row(page)).toHaveAccessibleDescription("11 settings 3 changed");
  await openConfig(page);

  await config.getByLabel("Enabled", { exact: true }).uncheck();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveCount(0);
  await save.click();
  await expect(save).toHaveCount(0);
  // Saved, the bar's Save is gone: the focus is on the window, not lost.
  await expect(config).toBeFocused();
  await choose(config.getByLabel("Values for", { exact: true }), "Preview");
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  await expect(config.getByText("Used when you test the bot before publishing.", { exact: true })).toBeVisible();
  await config.getByLabel("Greeting", { exact: true }).fill("Preview greeting");
  await save.click();
  await expect(save).toHaveCount(0);
  await choose(config.getByLabel("Values for", { exact: true }), "Live bot");
  await expect(config.getByLabel("Enabled", { exact: true })).not.toBeChecked();
  // Reset all asks first, then puts every saved setting back.
  await config.getByRole("button", { name: "Reset all settings to defaults", exact: true }).click();
  const resetAll = page.getByRole("alertdialog", { name: "Reset all settings?", exact: true });
  await expect(resetAll).toContainText("Every setting goes back to its default. This can't be undone.");
  await resetAll.getByRole("button", { name: "Reset all", exact: true }).click();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  // With nothing changed, neither Reset all nor a row's Reset shows.
  await expect(config.getByRole("button", { name: "Reset all settings to defaults", exact: true })).toHaveCount(0);
  await expect(config.getByRole("button", { name: /^Reset .* to default$/ })).toHaveCount(0);
  const cooldown = config.getByLabel("Cooldown (seconds)", { exact: true });
  await cooldown.fill("");
  await save.click();
  await expect(config.getByRole("alert")).toContainText("Enter a number");
  // The problem marks its field and gives it the focus.
  await expect(cooldown).toBeFocused();
  await expect(cooldown).toHaveAttribute("aria-invalid", "true");
  // A row's Reset only forgets an unsaved change when nothing was saved: no request, nothing left to save.
  const beforeReset = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  await config.getByRole("button", { name: "Reset Cooldown (seconds) to default", exact: true }).click();
  await expect(cooldown).toHaveValue("30");
  await expect(config.getByRole("alert")).toHaveCount(0);
  await expect(save).toHaveCount(0);
  const afterReset = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(afterReset.revision).toBe(beforeReset.revision);
  await page.screenshot({ path: "/tmp/bot-config-settings.png", fullPage: true });
});

test("server settings follow the defaults until changed, keep their own values, and hold a switch or a close while unsaved", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings&mockDraft=changed");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = await openConfig(page);
  const server = config.getByLabel("Server", { exact: true });
  const mode = config.getByLabel("Values for", { exact: true });
  const greeting = config.getByLabel("Greeting", { exact: true });
  // In a server, a setting with its own value says so under it, with the way back to the bot's.
  const useDefault = config.getByRole("button", { name: "Use bot default for Greeting", exact: true });
  const save = config.getByRole("button", { name: "Save changes", exact: true });
  const bar = config.locator(".dash-save-box");
  await greeting.fill("Welcome everyone");
  await save.click();
  await expect(save).toHaveCount(0);

  await choose(server, "Cozy Corner");
  // Every field is live, and shows the bot's default until it is changed here: nothing under it.
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(greeting).toBeEnabled();
  await expect(useDefault).toHaveCount(0);
  await expect(config.getByText("Change for this server")).toHaveCount(0);
  await expect(config.getByLabel("Owner note", { exact: true })).toHaveCount(0);
  await greeting.fill("Hello Cozy Corner");
  await expect(useDefault).toBeVisible();
  await expect(config.getByText("Changed for this server", { exact: true })).toBeVisible();
  await save.click();
  await expect(save).toHaveCount(0);
  await expect(useDefault).toBeVisible();

  await choose(server, "Dice Goblins");
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(useDefault).toHaveCount(0);
  await greeting.fill("Hello Dice Goblins");
  await save.click();
  await expect(save).toHaveCount(0);
  // Book Club is absent from the owner's usual server list; ownership still grants config access.
  await choose(server, "Book Club");
  await expect(greeting).toHaveValue("Welcome everyone");
  await greeting.fill("Hello Book Club");
  await save.click();
  await expect(save).toHaveCount(0);
  const defaults = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(defaults.values.greeting).toBe("Welcome everyone");
  expect(defaults.guild).toBeNull();
  await expect(config.getByText("Changes here apply only in Book Club.", { exact: true })).toBeVisible();

  await choose(server, "Cozy Corner");
  await expect(greeting).toHaveValue("Hello Cozy Corner");
  // "Use bot default" puts the bot's default back; the save takes this server's own value off. From the keyboard, the
  // link goes and the focus goes back to its field.
  await useDefault.focus();
  await page.keyboard.press("Enter");
  await expect(greeting).toHaveValue("Welcome everyone");
  await expect(useDefault).toHaveCount(0);
  await expect(greeting).toBeFocused();
  await save.click();
  await expect(save).toHaveCount(0);
  const cozy = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi", false, "900000000000000001"));
  expect(cozy.overrides).not.toHaveProperty("greeting");
  await choose(server, "Bot defaults");
  await greeting.fill("A new welcome");
  await save.click();
  await expect(save).toHaveCount(0);
  await choose(server, "Cozy Corner");
  await expect(greeting).toHaveValue("A new welcome");
  await greeting.fill("Unsaved greeting");
  // Another server, "Values for" or closing the window while something is unsaved: held back. The bar turns red and
  // shakes, as Discord's does, and nothing moves.
  await choose(server, "Dice Goblins");
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(server).toHaveText("Cozy Corner");
  await expect(greeting).toHaveValue("Unsaved greeting");
  await choose(mode, "Preview");
  await expect(mode).toHaveText("Live bot");
  await page.keyboard.press("Escape");
  await expect(config).toBeVisible();
  await config.getByRole("button", { name: "Close window", exact: true }).click();
  await expect(config).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  // Reset: the edit is gone, and everything works again.
  await config.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(greeting).toHaveValue("A new welcome");
  await choose(mode, "Preview");

  await expect(mode).toHaveText("Preview");
  // Test values say so: the bot-wide choice is the test bot's.
  await expect(server).toHaveText("Test defaults");
  // The three-server fixture has a made-up preview server, not a guessed live guild.
  await server.click();
  await expect(page.getByRole("listbox").getByRole("option")).toHaveText(["Test defaults", "Test server"]);
  await page.getByRole("option", { name: "Test server", exact: true }).click();
  await expect(greeting).toHaveValue("Hello!");
  await greeting.fill("Preview server welcome");
  await save.click();
  await expect(save).toHaveCount(0);
  await choose(mode, "Live bot");
  await expect(server).toHaveText("Cozy Corner");
  await expect(greeting).toHaveValue("A new welcome");
  await expect(useDefault).toHaveCount(0);
  await choose(server, "Dice Goblins");
  await expect(greeting).toHaveValue("Hello Dice Goblins");
  await choose(mode, "Preview");
  await expect(server).toHaveText("Test server");
  await expect(greeting).toHaveValue("Preview server welcome");
  await page.screenshot({ path: "/tmp/bot-guild-config-settings.png", fullPage: true });
});

test("channel and role pickers, durations and time zones save per server; outside a server an id is pasted and checked", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = await openConfig(page);
  const save = config.getByRole("button", { name: "Save changes", exact: true });
  // The draft is the live version: no "Values for", only the server picker.
  await expect(config.getByLabel("Values for", { exact: true })).toHaveCount(0);
  // Bot defaults: no server, so no channel or role rows, and one line saying where they are.
  await expect(config.getByText("Channel and role settings are set per server.", { exact: true })).toBeVisible();
  await expect(config.getByLabel("Announcement channel", { exact: true })).toHaveCount(0);
  // Its link takes the focus to the server picker.
  await config.getByRole("button", { name: "Choose a server", exact: true }).click();
  await expect(config.getByLabel("Server", { exact: true })).toBeFocused();
  await choose(config.getByLabel("Server", { exact: true }), "Cozy Corner");

  // A channel or a role is picked in a closed drop-down, typed into to find one.
  await config.getByLabel("Announcement channel", { exact: true }).click();
  const announce = page.getByRole("listbox", { name: "Choices for Announcement channel", exact: true });
  // Only the kinds it takes: text and announcement channels, not the voice channel or the forum. As Discord lists them:
  // the kind as a mark (no typed "#"), the name, and only the category at the end.
  await expect(announce.getByRole("option")).toHaveText([/^The channel the command ran in$/, /^general/, /^bot-playground/, /^memes/, /^announcementsInfo$/]);
  await announce.getByRole("option", { name: /^announcements/ }).click();
  await expect(announce).toHaveCount(0);
  // Several: each pick toggles a chip in the field and the list stays open.
  const watched = page.getByRole("listbox", { name: "Choices for Watched channels", exact: true });
  await config.getByLabel("Watched channels", { exact: true }).fill("lou");
  await watched.getByRole("option", { name: /^Lounge/ }).click();
  await watched.getByRole("option", { name: /^memes/ }).click();
  await page.keyboard.press("Escape");
  // Its limit, under it, is said with it.
  await expect(config.getByLabel("Roles to ping", { exact: true })).toHaveAccessibleDescription(/Up to 3\./);
  await config.getByLabel("Roles to ping", { exact: true }).click();
  const ping = page.getByRole("listbox", { name: "Choices for Roles to ping", exact: true });
  await ping.getByRole("option", { name: "@Mods" }).click();
  await ping.getByRole("option", { name: "@Regulars" }).click();
  await page.keyboard.press("Escape");
  // Escape closed the lists only: the window stays.
  await expect(config).toBeVisible();
  // A duration and a time zone are typed straight in: no box to tick first.
  // What a duration reads as is said only when it isn't what was typed.
  await config.getByLabel("Reminder every", { exact: true }).fill("150m");
  await expect(config.getByText("Reads as 2h 30m.")).toBeVisible();
  await config.getByLabel("Time zone", { exact: true }).fill("tokyo");
  // Its list of zones is open over the bar: Tab leaves the field, the list goes, and the words stay.
  await page.keyboard.press("Tab");
  await save.click();
  await expect(save).toHaveCount(0);
  const saved = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi", false, "900000000000000001"));
  expect(saved.values).toMatchObject({ announceChannel: "910000000000000004", watchedChannels: ["910000000000000011", "910000000000000003"], pingRoles: ["915000000000000001", "915000000000000002"], reminderEvery: 9_000_000, zone: "Asia/Tokyo" });
  await expect(config.getByRole("list", { name: "Chosen for Watched channels" }).getByRole("listitem")).toHaveText(["Lounge", "memes"]);
  await config.getByRole("button", { name: "Remove Lounge", exact: true }).click();
  await save.click();
  await expect(save).toHaveCount(0);

  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings&mockPickers=outside");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await openConfig(page);
  await choose(config.getByLabel("Server", { exact: true }), "Cozy Corner");
  // Outside the server: no list, and a box to paste an id, which the save checks (the mock forgets settings on a reload).
  await expect(config.getByText("Join this server in Discord to browse its channels and roles.", { exact: false }).first()).toBeVisible();
  await expect(config.getByRole("listbox")).toHaveCount(0);
  await config.getByLabel("Helper role", { exact: true }).fill("<@&925000000000000001>");
  await config.getByLabel("Helper role", { exact: true }).locator("xpath=following-sibling::button[1]").click();
  await save.click();
  // The server's no is said in the bar, over its Save.
  await expect(config.getByRole("alert")).toContainText("isn't a role of that server");
  await page.screenshot({ path: "/tmp/bot-config-pickers.png", fullPage: true });
});

test("while a save is on its way its fields are off, drop-downs too: a press opens no list, so no pick made then is lost", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=looks&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = await openConfig(page);
  await choose(config.getByLabel("Server", { exact: true }), "Cozy Corner");
  // The save takes a moment.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const real = api.setBotConfig.bind(api);
    api.setBotConfig = async (...args: Parameters<typeof real>) => {
      await new Promise((done) => setTimeout(done, 1500));
      return real(...args);
    };
  });
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("45");
  const save = config.getByRole("button", { name: "Save changes", exact: true });
  await save.click();
  // The fieldset is off: a drop-down typed into, pressed on its arrow, and a plain one, open nothing, and both look off.
  // (Forced: a field that is off would make the click wait for it.)
  const watched = config.locator(".dc-combo", { has: page.getByLabel("Watched channels", { exact: true }) });
  await watched.locator(".dc-select-arrow").click({ force: true });
  const tone = config.getByLabel("Tone", { exact: true });
  await tone.click({ force: true });
  await expect(page.getByRole("listbox")).toHaveCount(0);
  await expect(watched).toHaveCSS("opacity", "0.5");
  await expect(tone).toHaveCSS("opacity", "0.5");
  // Saved: they open again.
  await expect(save).toHaveCount(0);
  await expect(watched).toHaveCSS("opacity", "1");
  // (The arrow takes no pointer itself: the press is the box's, as above.)
  await watched.locator(".dc-select-arrow").click({ force: true });
  await expect(page.getByRole("listbox", { name: "Choices for Watched channels", exact: true })).toBeVisible();
});
