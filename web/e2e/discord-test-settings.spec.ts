import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/**
 * A bot's test settings at its first publish (`?mock=first-publish`: penny, never published, with a welcome message
 * written while testing, a rules reminder sped up to a minute and no cooldown; its tone left as it was): the chat's Publish
 * card offers them, none chosen; what is chosen is copied to the live bot once it is published; Configuration offers
 * the rest after; and its window says "test" where its values are test values.
 */

const NOTE = "You changed these while testing. Choose any to keep when @penny goes live. The rest start at their defaults.";
const GREETING = "Welcome to the Tavern, {user}! Grab a seat by the fire, read #rules before you post, then say hi in #introductions and pick your roles in #roles. Have fun!";
const card = (page: Page) => page.getByRole("region", { name: "Publish @penny" });
const live = (page: Page) => page.evaluate(async () => (await (window as unknown as MockWindow).api.botConfig("bot_penny")).values);

async function openChat(page: Page) {
  await page.goto("/?mock=first-publish&fast");
  await expect(card(page)).toBeVisible();
}
/** Its Settings tab, from the stored mock (a reload keeps penny's settings), and the Configuration window. */
async function openConfig(page: Page, url = "/bots/bot_penny?tab=settings") {
  await page.goto(url);
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Configuration", exact: true }).click();
  const config = page.getByRole("dialog", { name: "Configuration", exact: true });
  await expect(config).toBeVisible();
  return config;
}
async function choose(select: Locator, name: string) {
  await select.click();
  await select.page().getByRole("listbox").getByRole("option", { name, exact: true }).click();
}

test("the first publish offers the test settings, none chosen; the greeting chosen goes live alone; Configuration offers the rest", { tag: "@smoke" }, async ({ page }) => {
  await openChat(page);
  const offer = card(page).getByRole("group", { name: "Your test settings" });
  await expect(offer).toHaveAccessibleDescription(NOTE);
  // The three that differ from the defaults, in their order, none checked; each with its test value and the default.
  const boxes = offer.getByRole("checkbox");
  await expect(boxes).toHaveCount(3);
  for (const box of await boxes.all()) await expect(box).not.toBeChecked();
  await expect(offer.getByRole("checkbox", { name: "Welcome message" })).toHaveAccessibleDescription(`${GREETING} Default: Hello!`);
  // A duration in words: "1m" could be read as a month.
  await expect(offer.getByRole("checkbox", { name: "Rules reminder every" })).toHaveAccessibleDescription("1 minute Default: 1 day");
  await expect(offer.getByRole("checkbox", { name: "Cooldown (seconds)" })).toHaveAccessibleDescription("0 Default: 30");
  // Not its tone (left as it was), nor its welcome channel (a channel is chosen per server).
  await expect(offer.getByRole("checkbox", { name: "Tone" })).toHaveCount(0);

  // Never published: no version number in its title or its button.
  await expect(card(page).getByText("Publish @penny?", { exact: true })).toBeVisible();
  // The greeting, cut at 2 lines, shows whole with Show all right under it, by any hand: its own press, which ticks
  // nothing.
  const greeting = offer.getByText(/^Welcome to the Tavern/);
  const showAll = offer.getByRole("button", { name: "Show all" });
  await expect(showAll).toHaveAttribute("aria-expanded", "false");
  const clamped = await greeting.evaluate(element => element.scrollHeight > element.clientHeight);
  expect(clamped).toBe(true);
  await showAll.focus();
  await page.keyboard.press("Enter");
  const showLess = offer.getByRole("button", { name: "Show less" });
  await expect(showLess).toHaveAttribute("aria-expanded", "true");
  await expect(showLess).toBeFocused();
  expect(await greeting.evaluate(element => element.scrollHeight > element.clientHeight + 1)).toBe(false);
  await expect(offer.getByRole("checkbox", { name: "Welcome message" })).not.toBeChecked();
  // Only a text value says Show all: the others are short.
  await expect(offer.getByRole("button", { name: /^Show (all|less)$/ })).toHaveCount(1);

  await offer.getByText("Welcome message", { exact: true }).click();
  await expect(offer.getByRole("checkbox", { name: "Welcome message" })).toBeChecked();
  await card(page).getByRole("button", { name: "Publish", exact: true }).click();
  // The card's one toast: it has no publish toast of its own.
  await expect(page.locator("[data-sonner-toast]")).toHaveText(["1 test setting is live too."]);
  await expect(page.getByRole("region", { name: "Add @penny to Discord" })).toBeVisible();
  // The live greeting is the test one; nothing else changed.
  expect(await live(page)).toMatchObject({ welcome: GREETING, rulesEvery: 86_400_000, cooldown: 30, tone: "friendly" });

  // Configuration, live: one line under where the values apply, with Review.
  const config = await openConfig(page);
  await expect(config.getByLabel("Welcome message", { exact: true })).toHaveValue(GREETING);
  const line = config.getByText("2 test settings aren't live.", { exact: true });
  await expect(line).toBeVisible();
  const review = config.getByRole("button", { name: "Review", exact: true });
  await expect(review).toHaveAccessibleDescription("2 test settings aren't live.");
  await review.click();
  const dialog = page.getByRole("alertdialog", { name: "Use test settings" });
  await expect(dialog).toContainText("Choose the ones to use live. The others stay as they are.");
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await expect(dialog.getByRole("checkbox", { name: "Rules reminder every" })).toHaveAccessibleDescription("1 minute Live now: 1 day");
  // Nothing checked: it can't be pressed. Checked, it says how many it uses.
  await expect(dialog.getByRole("button", { name: "Use settings" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Rules reminder every" }).check();
  await dialog.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  await expect(dialog.getByRole("button", { name: "Use 2 settings" })).toBeEnabled();
  await dialog.getByRole("checkbox", { name: "Cooldown (seconds)" }).uncheck();
  await dialog.getByRole("button", { name: "Use 1 setting" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("1 test setting is live now.")).toBeVisible();
  // The window holds the new value, flashed where it is, and the line counts what is left.
  const reminder = config.getByLabel("Rules reminder every", { exact: true });
  await expect(reminder).toHaveValue("1m");
  await expect(reminder).toHaveCSS("animation-name", "dc-callout-border");
  await expect(config.getByText("1 test setting isn't live.", { exact: true })).toBeVisible();
  await config.getByRole("button", { name: "Review", exact: true }).click();
  await dialog.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  await dialog.getByRole("button", { name: "Use 1 setting" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(config.getByLabel("Cooldown (seconds)", { exact: true })).toHaveValue("0");
  // All live: the line goes.
  await expect(config.getByText(/aren't live|isn't live/)).toHaveCount(0);
  await expect(config.getByRole("button", { name: "Review", exact: true })).toHaveCount(0);
  // Review went with the line: the focus it had back is on the window, not lost.
  await expect(config).toBeFocused();
  expect(await live(page)).toMatchObject({ welcome: GREETING, rulesEvery: 60_000, cooldown: 0, tone: "friendly" });
});

test("the bar's Publish asks first, with the card's ticks: Cancel publishes nothing, focus back on Publish; one toast says both", async ({ page }) => {
  await openChat(page);
  // Ticked on the card: still ticked in the window the bar opens.
  await card(page).getByRole("group", { name: "Your test settings" }).getByText("Welcome message", { exact: true }).click();
  const bar = page.getByRole("status", { name: "@penny in Discord" });
  const publish = bar.getByRole("button", { name: "Publish", exact: true });
  await publish.focus();
  await page.keyboard.press("Enter");
  const ask = page.getByRole("alertdialog", { name: "Publish @penny?" });
  // Its line is the window's own text, under its title; the boxes are named.
  await expect(ask).toHaveAccessibleDescription(NOTE);
  const offer = ask.getByRole("group", { name: "Your test settings" });
  await expect(offer.getByRole("checkbox")).toHaveCount(3);
  await expect(offer.getByRole("checkbox", { name: "Welcome message" })).toBeChecked();
  await expect(offer.getByRole("checkbox", { name: "Cooldown (seconds)" })).not.toBeChecked();
  await expect(offer.getByRole("checkbox", { name: "Rules reminder every" })).toHaveAccessibleDescription("1 minute Default: 1 day");
  // Cancel (Escape): nothing is published, and the focus is back on the bar's Publish.
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(publish).toBeFocused();
  expect(await page.evaluate(async () => (await (window as unknown as MockWindow).api.bot("bot_penny")).releasedVersion)).toBeNull();
  await expect(card(page)).toBeVisible();

  await publish.click();
  await offer.getByRole("checkbox", { name: "Welcome message" }).uncheck();
  await offer.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  await ask.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(ask).toHaveCount(0);
  // One toast a press: the publish's, with the copy under it.
  const toasts = page.locator("[data-sonner-toast]");
  await expect(toasts).toHaveCount(1);
  await expect(toasts).toContainText(/@penny version \d+ is live/);
  await expect(toasts).toContainText("1 test setting is live too.");
  expect(await live(page)).toMatchObject({ welcome: "Hello!", rulesEvery: 86_400_000, cooldown: 0 });
});

test("a publish never waits long on what it would offer: the bar's Publish goes on with none when the changes are slow", async ({ page }) => {
  await page.addInitScript(() => {
    let held: { changes: (id: string) => Promise<unknown> } | undefined;
    Object.defineProperty(window, "api", { configurable: true, get: () => held, set: (api) => {
      api.changes = () => new Promise(() => {});
      held = api;
    } });
  });
  await page.goto("/?mock=first-publish&fast");
  const bar = page.getByRole("status", { name: "@penny in Discord" });
  const started = Date.now();
  await bar.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.locator("[data-sonner-toast]")).toContainText(/@penny version \d+ is live/, { timeout: 8_000 });
  expect(Date.now() - started).toBeLessThan(7_000);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(await live(page)).toMatchObject({ welcome: "Hello!", cooldown: 30 });
});

test("the bot page's Publish changes on a bot whose live version has no settings yet: asked first, one toast", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-settings&fast");
  await page.getByRole("banner").getByRole("button", { name: /^Publish changes/ }).click();
  const ask = page.getByRole("alertdialog", { name: "Publish @penny?" });
  await ask.getByRole("checkbox", { name: "Rules reminder every" }).check();
  await ask.getByRole("button", { name: "Publish", exact: true }).click();
  await expect(ask).toHaveCount(0);
  const toasts = page.locator("[data-sonner-toast]");
  await expect(toasts).toHaveCount(1);
  await expect(toasts).toContainText("penny is published. It answers once it's in a channel.");
  await expect(toasts).toContainText("1 test setting is live too.");
  expect(await live(page)).toMatchObject({ welcome: "Hello!", rulesEvery: 60_000, cooldown: 30 });
});

test("Add to Discord's release asks first, its button in the add button's words; the bot is added with the one chosen", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-publish&fast");
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
  const add = page.getByRole("dialog", { name: "Add penny to Discord" });
  await add.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Cozy Corner/ }).click();
  await expect(add.getByRole("combobox", { name: "Channel" })).toContainText("general");
  await add.getByRole("button", { name: "Add penny to #general" }).click();
  // The window asks what its button says.
  const ask = page.getByRole("alertdialog", { name: "Add penny to #general?" });
  await expect(ask.getByRole("checkbox")).toHaveCount(3);
  await ask.getByRole("checkbox", { name: "Welcome message" }).check();
  await ask.getByRole("button", { name: "Add penny to #general" }).click();
  await expect(ask).toHaveCount(0);
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #general/ })).toBeVisible();
  await expect(page.getByText("1 test setting is live too.")).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: GREETING, rulesEvery: 86_400_000, cooldown: 30 });
});

test("publishing without choosing starts the live bot at its defaults, as before", async ({ page }) => {
  await openChat(page);
  await card(page).getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByRole("region", { name: "Add @penny to Discord" })).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: "Hello!", rulesEvery: 86_400_000, cooldown: 30 });
  await expect(page.getByText(/test settings? (is|are) live/)).toHaveCount(0);
  const config = await openConfig(page);
  await expect(config.getByText("3 test settings aren't live.", { exact: true })).toBeVisible();
});

test("Review with unsaved changes shakes the bar; an offer changed meanwhile is read again and said", async ({ page }) => {
  await openChat(page);
  await card(page).getByRole("button", { name: "Publish", exact: true }).click();
  await expect(page.getByRole("region", { name: "Add @penny to Discord" })).toBeVisible();
  const config = await openConfig(page);
  const bar = config.locator(".dash-save-box");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("10");
  await config.getByRole("button", { name: "Review", exact: true }).click();
  // Held back, like any leave: the bar turns red and shakes, and no window opens.
  await expect(bar).toHaveAttribute("data-asked", "");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await config.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(config.getByLabel("Cooldown (seconds)", { exact: true })).toHaveValue("30");

  await config.getByRole("button", { name: "Review", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Use test settings" });
  await dialog.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  // Meanwhile its test cooldown is set back to the live one, so it isn't offered any more.
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    const test = await api.botConfig("bot_penny", true);
    await api.setBotConfig("bot_penny", { values: { cooldown: 30 }, revision: test.revision, schemaVersion: test.schemaVersion }, true);
  });
  await dialog.getByRole("button", { name: "Use 1 setting" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("These changed. Check them again.");
  // Read again: two left, none checked, so nothing is used until one is checked again.
  await expect(dialog.getByRole("checkbox")).toHaveCount(2);
  await expect(dialog.getByRole("checkbox", { name: "Cooldown (seconds)" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Use settings" })).toBeDisabled();
  await dialog.getByRole("checkbox", { name: "Welcome message" }).check();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(config.getByText("2 test settings aren't live.", { exact: true })).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: "Hello!", cooldown: 30 });
});

test("where the window shows test values it says so: Test defaults, and what publishing does", async ({ page }) => {
  // Never published: test values only.
  const config = await openConfig(page, "/bots/bot_penny?mock=first-publish&fast&tab=settings");
  await expect(config.getByLabel("Server", { exact: true })).toHaveText("Test defaults");
  await expect(config.getByText("These are only for testing. When you publish, you can choose which ones to use live.", { exact: true })).toBeVisible();
  await expect(config.getByLabel("Welcome message", { exact: true })).toHaveValue(GREETING);
  await expect(config.getByText(/aren't live|isn't live/)).toHaveCount(0);

  // A live bot whose draft has changes: "Values for" picks, and the bot-wide choice follows it.
  const mochi = await openConfig(page, "/bots/bot_mochi?mock=seeded&fast&tab=settings&mockDraft=changed");
  const server = mochi.getByLabel("Server", { exact: true });
  await expect(server).toHaveText("Bot defaults");
  await choose(mochi.getByLabel("Values for", { exact: true }), "Preview");
  await expect(server).toHaveText("Test defaults");
  await server.click();
  await expect(page.getByRole("listbox").getByRole("option").first()).toHaveText("Test defaults");
  await page.keyboard.press("Escape");
  await choose(mochi.getByLabel("Values for", { exact: true }), "Live bot");
  await expect(server).toHaveText("Bot defaults");
});

test("the card's Publish waits until it's known what it publishes; Not now doesn't", async ({ page }) => {
  // The changes take a while, as a real server's comparing code can.
  await page.addInitScript(() => {
    let held: { changes: (id: string) => Promise<unknown> } | undefined;
    Object.defineProperty(window, "api", { configurable: true, get: () => held, set: (api) => {
      const changes = api.changes.bind(api);
      api.changes = async (id: string) => { await new Promise(done => setTimeout(done, 1500)); return changes(id); };
      held = api;
    } });
  });
  await page.goto("/?mock=first-publish&fast");
  // Publish keeps its fill, busy (its dots), and takes no press; Not now is as ever.
  const publish = card(page).getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toHaveAttribute("aria-busy", "true");
  // (Forced: Playwright would wait for it to take presses again.)
  await publish.click({ force: true });
  await expect(card(page).getByRole("button", { name: "Not now" })).not.toHaveAttribute("aria-disabled", "true");
  expect(await page.evaluate(async () => (await (window as unknown as MockWindow).api.bot("bot_penny")).releasedVersion)).toBeNull();
  // In: the offer, and then Publish.
  await expect(card(page).getByRole("group", { name: "Your test settings" })).toBeVisible();
  await expect(publish).not.toHaveAttribute("aria-busy", "true");
});

test("a copy refused after publishing says so for a while, and Open Settings opens Configuration on what's left", async ({ page }) => {
  await openChat(page);
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    api.copyTestSettings = async () => { throw new Error("Test settings changed. Reload and try again."); };
  });
  await card(page).getByRole("group", { name: "Your test settings" }).getByText("Welcome message", { exact: true }).click();
  await card(page).getByRole("button", { name: "Publish", exact: true }).click();
  // Only the refused toast: it says it was published.
  const toast = page.locator("[data-sonner-toast]").filter({ hasText: "Published, but your test settings didn't go live." });
  await expect(toast).toBeVisible();
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(1);
  await expect(toast).toHaveAttribute("data-type", "warning");
  await expect(page.getByRole("region", { name: "Add @penny to Discord" })).toBeVisible();
  await toast.getByRole("button", { name: "Open Settings" }).click();
  await expect(page).toHaveURL(/\/bots\/bot_penny\?.*tab=settings/);
  const config = page.getByRole("dialog", { name: "Configuration", exact: true });
  await expect(config.getByText("3 test settings aren't live.", { exact: true })).toBeVisible();
  // Opened once: the address no longer asks for it, so coming back to the tab doesn't open it again.
  await expect(page).not.toHaveURL(/open=config/);
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  await expect(config).toHaveCount(0);
});

test("a long offer shows its first 4, then Show N more, which shows the rest and goes on from the first of them", async ({ page }) => {
  // penny with four more settings changed while testing.
  await page.addInitScript(() => {
    let held: { changes: (id: string) => Promise<{ testSettings: unknown[] }> } | undefined;
    Object.defineProperty(window, "api", { configurable: true, get: () => held, set: (api) => {
      const changes = api.changes.bind(api);
      api.changes = async (id: string) => {
        const read = await changes(id);
        const more = ["Daily tip", "Goodbye message", "Level-up message", "Starboard threshold"].map((label, at) => ({ key: `extra${at}`, field: { type: "number", label, default: 0 }, value: at + 2, live: 0 }));
        return { ...read, testSettings: [...read.testSettings, ...more] };
      };
      held = api;
    } });
  });
  await page.goto("/?mock=first-publish&fast");
  const offer = card(page).getByRole("group", { name: "Your test settings" });
  await expect(offer.getByRole("checkbox")).toHaveCount(4);
  const more = card(page).getByRole("button", { name: "Show 3 more" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(offer.getByRole("checkbox")).toHaveCount(7);
  await expect(more).toHaveCount(0);
  await expect(offer.getByRole("checkbox", { name: "Goodbye message" })).toBeFocused();
});

test("Add to Discord for a voice bot (no channel to pick): asked before Discord's screen, the link carries the choice, the install copies it", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-publish-voice&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  const ask = page.getByRole("alertdialog", { name: "Add penny to Discord?" });
  await expect(ask).toHaveAccessibleDescription(NOTE);
  await ask.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  await ask.getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_penny&testSettings=cooldown$/);
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("listbox").getByRole("option", { name: "Dice Goblins", exact: true }).click();
  await page.getByRole("button", { name: "Authorize" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live/ })).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: "Hello!", rulesEvery: 86_400_000, cooldown: 0 });
  // The server's copy, said on the way back once, then out of the address.
  await expect(page.locator("[data-sonner-toast]")).toHaveText(["1 test setting is live too."]);
  await expect(page).not.toHaveURL(/testSettings=/);
});

test("Add to Discord for a bot that picks its channel: nothing asked before Discord's screen, asked once at the channel's confirm", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-publish&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_penny$/);
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("listbox").getByRole("option", { name: "Dice Goblins", exact: true }).click();
  await page.getByRole("button", { name: "Authorize" }).click();
  const pick = page.getByRole("dialog", { name: "Where should penny work?" });
  await pick.getByRole("button", { name: "Add penny to #tavern" }).click();
  // Still unpublished on the way back: the confirm is where it's published, and where it asks.
  const ask = page.getByRole("alertdialog", { name: "Add penny to #tavern?" });
  await ask.getByRole("checkbox", { name: "Welcome message" }).check();
  await ask.getByRole("button", { name: "Add penny to #tavern" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #tavern/ })).toBeVisible();
  await expect(page.getByText("1 test setting is live too.")).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: GREETING, rulesEvery: 86_400_000, cooldown: 30 });
});

test("Add to Discord for a voice bot whose copy is refused on the way: the bot is added, and the refused toast says so once", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-publish-voice&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  const ask = page.getByRole("alertdialog", { name: "Add penny to Discord?" });
  await ask.getByRole("checkbox", { name: "Cooldown (seconds)" }).check();
  await ask.getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_penny&testSettings=cooldown$/);
  // Meanwhile its test cooldown is set back, so it isn't offered any more when the install publishes it. (The pretend
  // Discord page's mock, once it's there.)
  await page.getByRole("button", { name: "Authorize" }).waitFor();
  await page.waitForFunction(() => !!(window as unknown as Partial<MockWindow>).api);
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    const test = await api.botConfig("bot_penny", true);
    await api.setBotConfig("bot_penny", { values: { cooldown: 30 }, revision: test.revision, schemaVersion: test.schemaVersion }, true);
  });
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("listbox").getByRole("option", { name: "Dice Goblins", exact: true }).click();
  await page.getByRole("button", { name: "Authorize" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live/ })).toBeVisible();
  const toast = page.locator("[data-sonner-toast]");
  await expect(toast).toHaveText([/Published, but your test settings didn't go live\./]);
  await expect(page).not.toHaveURL(/testSettings=/);
  // Its Open Settings works over the success window, at the first press: the window goes, and Configuration opens on
  // what's left.
  await toast.getByRole("button", { name: "Open Settings" }).click();
  const config = page.getByRole("dialog", { name: "Configuration", exact: true });
  // Its greeting and reminder are still only in testing (the cooldown was set back meanwhile).
  await expect(config.getByText("2 test settings aren't live.", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog", { name: /penny is live/ })).toHaveCount(0);
});

test("an install window gives the focus back to Add to Discord on Cancel, read at the press", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=first-publish-voice&fast");
  const add = page.getByRole("banner").getByRole("button", { name: "Add to Discord" });
  await add.focus();
  await page.keyboard.press("Enter");
  const ask = page.getByRole("alertdialog", { name: "Add penny to Discord?" });
  await expect(ask).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(add).toBeFocused();
  // Nothing went to Discord.
  await expect(page).toHaveURL(/\/bots\/bot_penny/);
});

test("the card's Publish waits at most a few seconds for the changes, then publishes with nothing offered", async ({ page }) => {
  await page.addInitScript(() => {
    let held: { changes: (id: string) => Promise<unknown> } | undefined;
    Object.defineProperty(window, "api", { configurable: true, get: () => held, set: (api) => {
      api.changes = () => new Promise(() => {});
      held = api;
    } });
  });
  await page.goto("/?mock=first-publish&fast");
  const publish = card(page).getByRole("button", { name: "Publish", exact: true });
  await expect(publish).toHaveAttribute("aria-busy", "true");
  await expect(publish).not.toHaveAttribute("aria-busy", "true", { timeout: 6_000 });
  await publish.click();
  await expect(page.getByRole("region", { name: "Add @penny to Discord" })).toBeVisible();
  expect(await live(page)).toMatchObject({ welcome: "Hello!", cooldown: 30 });
});
