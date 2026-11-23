import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { authorize, chooseServer, type MockWindow } from "./mock-discord";

/** The Discord-style UI's bot page: its header, the notices with their fixes, and Activity. */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const hero = (page: Page, name: string) => page.getByRole("heading", { level: 2, name, exact: true });
const notice = (page: Page, text: string | RegExp) => page.locator("main").getByText(text);
/** A token the mock "Discord" knows: its first part is the app's id in base64, and "reset" makes Discord refuse it. */
const token = (appId: string, secret = "mockSecretPartOfTheTokenDoNotU") => `${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.${secret}`;
const PEBBLE = "1300000000000000077";
/** How often the mock was asked which servers an app is in: each is a call to Discord. */
const appGuildsCalls = (page: Page) => page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.appGuilds ?? 0);

test("the header: who it is, how it's doing, Build, and Publish changes once there are some", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(hero(page, "mochi")).toBeVisible();
  const header = page.locator("main > div").first();
  await expect(header).toContainText("Live in #dice-tower");
  await expect(header).toContainText(/Last used/);
  await expect(header).toContainText("Rolls dice for our D&D group");
  await expect(header).not.toContainText("Up to date");
  await expect(header).not.toContainText("Unpublished changes");
  await expect(page.getByRole("button", { name: "Publish changes" })).toHaveCount(0);
  // The bot's pages are one tab, Dashboard (once "Page").
  await expect(page.getByRole("tab")).toHaveText(["Activity", "Versions", "Dashboard", "Channels", "Share", "Settings", "Editors"]);
  await expect(page.getByText("Last 24 hours")).toBeVisible();
  // 14 seeded, and the mock's live traffic may add some.
  await expect(page.getByText(/^1\d uses$/)).toBeVisible();
  await expect(page.getByText(/\d+ ms\b/)).toHaveCount(0);

  // Build opens the chat with camel-builder: "@mochi " in its message box, ready to type, and mochi's test channel
  // beside it. A change there makes something to publish.
  await page.getByRole("button", { name: "Build mochi in the chat" }).click();
  await expect(page).toHaveURL(/\/$/);
  const message = page.getByRole("combobox", { name: "Message camel-builder" });
  await expect(message).toHaveValue("@mochi ");
  await expect(message).toBeFocused();
  await expect(page.getByRole("region", { name: "mochi's test channel" })).toBeVisible();
  await message.pressSequentially("add a help command");
  await message.press("Enter");
  await expect(page.getByText("Done: @mochi has /help now")).toBeVisible({ timeout: 15_000 });

  await rail(page).getByRole("link", { name: /^mochi,/ }).click();
  await expect(header).toContainText("Unpublished changes");
  await page.getByRole("button", { name: "Publish changes" }).click();
  await expect(page.getByText("mochi is updated in Discord")).toBeVisible();
  await expect(header).not.toContainText("Unpublished changes");
  await expect(page.getByRole("button", { name: "Publish changes" })).toHaveCount(0);
});

test("published but in no channel: the page says nobody can use it yet, with Add to Discord right there", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=not-installed&fast");
  const banner = page.getByRole("status").filter({ hasText: "penny is published, but it isn't in a Discord channel yet" });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("a bot only answers in the channels it's added to");
  // Discord's own screen (pretend, in mock mode), as the header's button.
  await banner.getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_penny$/);
  // In a channel already, or never published: nothing to say.
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect(page.getByText(/isn't in a Discord channel yet/)).toHaveCount(0);
  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 2, name: "penny" })).toBeVisible();
  await expect(page.getByText(/isn't in a Discord channel yet/)).toHaveCount(0);
});

test("Add to Discord, always in the header, picks the server on Discord's own screen and the channel here", async ({ page }) => {
  // A live bot has it too: for another channel, or another server.
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("banner").getByRole("button", { name: "Add to Discord" })).toBeVisible();

  await page.goto("/bots/bot_penny?mock=seeded&fast");
  await expect(hero(page, "penny")).toBeVisible();
  await expect(page.locator("main > div").first()).toContainText("Draft");
  // Never used yet: no uses, and nothing to filter.
  await expect(page.getByText("Last 24 hours")).toHaveCount(0);
  await expect(page.getByText("Nothing yet")).toBeVisible();
  await expect(page.getByRole("button", { name: /problem/ })).toHaveCount(0);

  // Straight to Discord's screen (pretend, in mock mode): it picks the server, with none preselected (no guild_id: the
  // last one used was easy to take for another with a near-identical name), and no channel (no webhook.incoming).
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_penny$/);
  await expect(page.getByRole("combobox", { name: "Server" })).toHaveText("Select a server");
  await expect(page.getByRole("combobox", { name: "Channel" })).toHaveCount(0);
  await chooseServer(page, "Dice Goblins");
  await page.getByRole("button", { name: "Authorize" }).click();

  // Back on its page, the last step: the server it went to with its picture (and a way to add it to another instead),
  // One channel or All channels, and One channel picked with a channel in it already (Dice Goblins has no #general:
  // its first), so one click adds it.
  const pick = page.getByRole("dialog", { name: "Where should penny work?" });
  await expect(pick.getByRole("status")).toContainText("Dice Goblins");
  await expect(pick).toContainText("Last step. You can change this later.");
  await expect(pick.getByRole("radiogroup", { name: "Channel" }).getByRole("radio")).toHaveCount(2);
  await expect(pick.getByRole("radio", { name: /^One channel/ })).toBeChecked();
  await expect(pick.getByRole("radio", { name: /^All channels/ })).not.toBeChecked();
  await expect(pick.getByRole("button", { name: "Wrong server? Add it to another" })).toBeVisible();
  await expect(pick.getByRole("combobox", { name: "Server" })).toHaveCount(0);
  await expect(pick.getByRole("combobox", { name: "Channel" })).toContainText("tavern");
  await pick.getByRole("button", { name: "Add penny to #tavern" }).click();

  // Released and in that channel, the server shown.
  const done = page.getByRole("dialog");
  await expect(done.getByRole("heading", { name: /penny is live in #tavern/ })).toBeVisible();
  await expect(done).toContainText("On Dice Goblins.");
  await expect(done.getByLabel("Server: Dice Goblins")).toBeVisible();
  // Not a voice bot: no call steps.
  await expect(done.getByText("Talk to it in a voice call")).toHaveCount(0);
  await expect(done.getByRole("link", { name: "Open in Discord" })).toHaveAttribute("href", "https://discord.com/channels/900000000000000002/920000000000000001");
  await done.getByRole("button", { name: "Back to builder" }).click();
  await expect(page).not.toHaveURL(/added|channelId/);
  await expect(page.locator("main > div").first()).toContainText("#tavern");

  // The in-app picker (Channels > Add to a channel) starts on the server it was last added to, and suggests #general.
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
  const dialog = page.getByRole("dialog", { name: "Add penny to another channel" });
  await expect(dialog.getByRole("combobox", { name: "Server" })).toContainText("Dice Goblins");
  await dialog.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Cozy Corner/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toContainText("general");
  await expect(dialog.getByRole("button", { name: "Add penny to #general" })).toBeEnabled();
});

test("someone who manages no server: who can add a bot, what to do until then, and Check again", async ({ page }) => {
  const guildCalls = () => page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.guilds ?? 0);
  const open = async () => {
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
    return page.getByRole("dialog", { name: "Add penny to Discord" });
  };
  await page.goto("/bots/bot_penny?mock=not-installed&mockServers=none&fast");
  const dialog = await open();
  await expect(dialog).toContainText("You don't manage a Discord server yet.");
  await expect(dialog).toContainText(
    "Only a server's owner or admins can add bots. Ask whoever runs your server to add penny, or make your own server in Discord. It's free. Until then, you can try it in its test channel here.",
  );
  // penny doesn't chat in DMs, so they aren't offered. Nothing to pick, nothing to confirm.
  await expect(dialog).not.toContainText("DMs");
  await expect(dialog.getByRole("combobox", { name: "Server" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: /^Add penny/ })).toHaveCount(0);
  // Check again asks for the list anew; still none, it says so.
  const before = await guildCalls();
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(dialog.getByText("Still no server you can add it to.")).toBeVisible();
  expect(await guildCalls()).toBe(before + 1);

  // They made a server meanwhile: Check again lists it, and the picker is back.
  await page.goto("/bots/bot_penny?mock=not-installed&mockServers=later&fast");
  const later = await open();
  await expect(later).toContainText("Only a server's owner or admins can add bots.");
  await later.getByRole("button", { name: "Check again" }).click();
  await expect(later.getByRole("combobox", { name: "Server" })).toBeVisible();
  await expect(later).not.toContainText("Only a server's owner or admins can add bots.");
  await expect(later).toContainText("Pick where it should live.");
});

test("a bot that chats in DMs needs no server: the add dialog, the page's note and Channels say so", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=dm-chat&mockServers=none&fast");
  // Not "nobody can use it": its owner can talk to it in their DMs with camelBot.
  const banner = page.getByRole("status").filter({ hasText: "penny is published." });
  await expect(banner).toContainText(
    "penny is published. You can talk to it in your Discord DMs with camelBot. It isn't in a server channel yet, so nobody in a server can use it. Add it to a server and pick its channel.",
  );
  await expect(banner.getByRole("button", { name: "Add to Discord" })).toBeVisible();
  await page.getByRole("tab", { name: "Channels" }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel).toContainText(
    "penny isn't in any channel right now. In a server, it only answers in the channels it's added to. You can still talk to it in your Discord DMs with camelBot.",
  );
  // Managing no server: first that it needs none, then, in a paragraph of its own, who can add it; no "until then".
  await panel.getByRole("button", { name: "Add to a channel" }).click();
  const dialog = page.getByRole("dialog", { name: "Add penny to Discord" });
  await expect(dialog).toContainText("You don't manage a Discord server yet.");
  await expect(dialog.locator("p").filter({ hasText: "You don't need a server" })).toHaveText("You don't need a server to use penny. You can use penny in Discord by DMing camelBot.");
  await expect(dialog.locator("p").filter({ hasText: "Only a server's owner" })).toHaveText(
    "Only a server's owner or admins can add bots. Ask whoever runs your server to add penny, or make your own server in Discord. It's free.",
  );
  await expect(dialog).not.toContainText("Until then");
  await expect(dialog.getByRole("button", { name: "Check again" })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Server" })).toHaveCount(0);
});

test("the list of servers failing: why, with Try again, never the help for having no server", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=not-installed&mockServers=fail&fast");
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
  const dialog = page.getByRole("dialog", { name: "Add penny to Discord" });
  const problem = dialog.getByRole("alert");
  await expect(problem).toContainText("Discord asked us to slow down. Try again in 30 s.");
  await expect(dialog).not.toContainText("Only a server's owner");
  await expect(dialog.getByRole("combobox", { name: "Server" })).toHaveCount(0);
  // Asked again, it answers: the picker.
  await problem.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("combobox", { name: "Server" })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("an app deleted on Discord: the notice says so, and Remove app moves the bot to Camel's app, in no server", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=app-deleted&fast");
  await expect(page.locator("main > div").first()).toContainText("Discord app deleted");
  await expect(notice(page, "Pebble was deleted on Discord, so pebble can't answer under it. Remove it here: pebble keeps its code and history, and the app no longer counts toward your 5.")).toBeVisible();
  await page.getByRole("button", { name: "Remove app…" }).click();
  const confirm = page.getByRole("group", { name: "Remove Pebble?" });
  // The safe choice has the focus; Keep it puts it back on the button that asked.
  await expect(confirm.getByRole("button", { name: "Keep it" })).toBeFocused();
  await confirm.getByRole("button", { name: "Keep it" }).click();
  await expect(page.getByRole("button", { name: "Remove app…" })).toBeFocused();
  await page.getByRole("button", { name: "Remove app…" }).click();
  await confirm.getByRole("button", { name: "Remove it" }).click();
  await expect(page.getByText("Pebble is removed. pebble is on Camel's app now, in no server yet: add it to Discord to use it again.")).toBeVisible();
  await expect(notice(page, /was deleted on Discord/)).toHaveCount(0);
  await expect(page.locator("main > div").first()).not.toContainText("Discord app deleted");
});

test("a token refused soon after it was added: the notice says why and how, with the field open", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=token-soon&fast");
  await expect(notice(page, /^Discord stopped accepting Pebble's token 4 minutes after you added it\. That happens when Reset Token is clicked again/)).toBeVisible();
  await expect(page.getByLabel("Bot token")).toBeFocused();
  await expect(page.getByRole("link", { name: /Open its Bot page/ })).toHaveAttribute("href", `https://discord.com/developers/applications/${PEBBLE}/bot`);
  await page.getByLabel("Bot token").fill(token(PEBBLE));
  await expect(page.getByText("Keep it private: don't reset it again.")).toBeVisible();
});

test("a token Discord stopped accepting: paste a new one right in the notice", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await expect(notice(page, "Pebble isn't answering because Discord stopped accepting its token, the key Discord gives you for your app. Paste a new one to fix it. It keeps its channels. Deleted the app on Discord? Remove it instead: pebble keeps its code and versions.")).toBeVisible();
  await page.getByRole("button", { name: "Paste a new token" }).click();
  const field = page.getByLabel("Bot token");
  await expect(field).toBeFocused();
  // A password field (only its value stays out of the accessibility tree), that browsers take for a one-time code, not
  // a password to save, and that writing assistants leave alone.
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "one-time-code");
  await expect(field).toHaveAttribute("data-gramm", "false");
  await expect(page.getByText("Goes straight to Camel, not into the chat. camel-builder never sees it.")).toBeVisible();

  // What's typed never reaches the accessibility tree, which screen readers and other apps read.
  await field.fill("my-client-secret");
  const cdp = await context.newCDPSession(page);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  expect(JSON.stringify(nodes)).not.toContain("my-client-secret");
  await cdp.detach();

  // Not a token: caught here, never sent, and the field is cleared.
  await field.press("Enter");
  await expect(page.getByText("That's not a bot token.")).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(field).toHaveAttribute("aria-invalid", "true");

  // Discord says no: checked as soon as it looks like a token, then cleared, ready for the next paste.
  await field.fill(token(PEBBLE, "resetTheTokenAgainPleaseNow1"));
  await expect(page.getByText("Discord didn't accept that token.")).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(page.getByRole("link", { name: "Bot page" })).toHaveAttribute("href", `https://discord.com/developers/applications/${PEBBLE}/bot`);

  // Another app's token says so, before anything is saved.
  await field.fill(token("1300000000000000042"));
  await expect(page.getByText(/That token is for .+, not Pebble\. Paste Pebble's token\./)).toBeVisible();

  // Help, one click away.
  await page.getByRole("button", { name: "How do I find my token?" }).click();
  await expect(page.getByText("Click Copy, then paste it above.")).toBeVisible();

  // Pasted, for real (from the clipboard): checked with Discord as it's pasted, saved, and the notice goes.
  const secret = "pastedSecretOnlyInTheClipboard01";
  await page.evaluate((text) => navigator.clipboard.writeText(text), token(PEBBLE, secret));
  await field.focus();
  await page.keyboard.press("ControlOrMeta+V");
  await expect(page.getByText("New token saved. pebble is answering again.")).toBeVisible();
  await expect(notice(page, /Discord stopped accepting/)).toHaveCount(0);
  // Focus isn't lost with the field: it goes to what the page says now.
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe("BODY");
  // Its app works again, but it isn't in its server yet: that's the next notice, and the header says so.
  await expect(notice(page, "Pebble isn't in Study Hall yet, so it can't answer there.")).toBeVisible();
  await expect(page.locator("main > div").first()).toContainText("Not answering in #general");
  // The rail says the same.
  await expect(rail(page).getByRole("link", { name: /^pebble,/ })).toHaveAccessibleName("pebble, Not answering in #general");

  // The token went to the (pretend) server and nowhere else: not the address, history, the page or storage.
  expect(page.url()).not.toContain(secret);
  const leftovers = await page.evaluate(() => ({
    history: `${window.location.href} ${JSON.stringify(window.history.state)} ${window.history.length}`,
    page: `${document.documentElement.outerHTML} ${[...document.querySelectorAll("input, textarea")].map((field) => (field as HTMLInputElement).value).join(" ")}`,
    // The mock server's own state stands in for the server's database, which keeps it: everything else is the app's.
    storage: JSON.stringify([
      Object.entries(window.localStorage),
      Object.entries(window.sessionStorage).filter(([key]) => key !== "camel-bots:mock"),
    ]),
  }));
  expect(leftovers.history).not.toContain(secret);
  expect(leftovers.page).not.toContain(secret);
  expect(leftovers.storage).not.toContain(secret);
});

test("a token Discord stopped accepting: Remove app is offered too (the app may have been deleted on Discord), keeping the bot", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await page.getByRole("button", { name: "Remove app (keeps the bot)…" }).click();
  const confirm = page.getByRole("group", { name: "Remove Pebble?" });
  await expect(confirm).toContainText("pebble keeps its code and versions");
  await confirm.getByRole("button", { name: "Remove it" }).click();
  await expect(page.getByText("Pebble is removed. pebble is on Camel's app now, in no server yet: add it to Discord to use it again.")).toBeVisible();
  await expect(notice(page, /Discord stopped accepting/)).toHaveCount(0);
});

for (const status of ["needs_token", "deleted"] as const) {
  test(`Delete bot, while its app is ${status}: offers Remove app instead`, async ({ page }) => {
    await page.goto(`/bots/bot_pebble?mock=${status === "deleted" ? "app-deleted" : "problems"}&fast`);
    await page.getByRole("tab", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Pause, download or delete" }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Delete pebble?" });
    await expect(dialog).toContainText(status === "deleted" ? "Pebble was deleted on Discord." : "Discord stopped accepting Pebble's token.");
    await expect(dialog).toContainText("Deleting pebble also erases its code and versions. To keep them, remove the app instead");
    await dialog.getByRole("button", { name: "Remove app instead…" }).click();
    await dialog.getByRole("group", { name: "Remove Pebble?" }).getByRole("button", { name: "Remove it" }).click();
    await expect(page.getByText("Pebble is removed.", { exact: false })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    // Back in the window it was asked from; closed, the page.
    await page.getByRole("dialog", { name: "Pause, download or delete" }).getByRole("button", { name: "Close window" }).click();
    await expect(page.getByRole("heading", { name: "pebble", level: 1 })).toBeVisible();
  });
}

test("the offline notices' link (fix=token) opens the token field at once", async ({ page }) => {
  await page.goto("/bots/bot_pebble?fix=token&mock=problems&fast");
  await expect(page.getByLabel("Bot token")).toBeFocused();
  // On a bot whose app is fine, it does nothing.
  await page.goto("/bots/bot_mochi?fix=token&mock=problems&fast");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByLabel("Bot token")).toHaveCount(0);
});

test("on an error the token field stays red, even while it has focus", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await page.getByRole("button", { name: "Paste a new token" }).click();
  const field = page.getByLabel("Bot token");
  await field.fill("not-a-token");
  await field.press("Enter");
  await expect(field).toBeFocused();
  const box = field.locator("..");
  const red = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--dc-red-text").trim());
  expect(red).toBe("#f23f42");
  await expect(box).toHaveCSS("border-color", "rgb(242, 63, 66)");
});

test("Cancel closes the token field", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await page.getByRole("button", { name: "Paste a new token" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByLabel("Bot token")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Paste a new token" })).toBeVisible();
});

test("an app that's turned off: Switch app opens the Switch app picker", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=problems&fast");
  await expect(notice(page, "Its Discord app is turned off, so juniper isn't answering. Switch to another app to keep it going.")).toBeVisible();
  await page.getByRole("button", { name: "Switch app" }).click();
  const dialog = page.getByRole("dialog", { name: "Switch juniper's app" });
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toHaveAttribute("aria-checked", "true");
  await dialog.getByRole("radio", { name: /^Camel's app/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Switch to Camel's app" }).click();
  await expect(dialog.getByText("Done. It now uses Camel's app. It keeps its channels.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(notice(page, /turned off/)).toHaveCount(0);
});

test("an own app that isn't in the bot's server: Add to server on Discord, and the notice goes once it's there", async ({ page, context }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await expect(notice(page, "Nimbus isn't in Dice Goblins yet, so it can't answer there.")).toBeVisible();
  // The header agrees: it can't answer there, and it hasn't for a while.
  const header = page.locator("main > div").first();
  await expect(header).toContainText("Not answering in #tavern");
  await expect(header.locator("[data-dot=yellow]")).toHaveCount(1);
  await expect(header).not.toContainText("Last used just now");
  const add = page.getByRole("link", { name: "Add to server (opens in a new tab)" });
  await expect(add).toHaveAttribute("href", /app=1300000000000000088.*guildId=900000000000000002/);
  await expect(add).toHaveAttribute("target", "_blank");
  const popup = context.waitForEvent("page");
  await add.click();
  // The link is replaced by the wait, which takes the focus; Try again opens Discord's page again.
  const waiting = page.locator("[data-slot=waiting]");
  await expect(waiting).toHaveText("Waiting for Discord…");
  await expect(waiting).toBeFocused();
  await expect(page.getByRole("link", { name: "Try again (opens in a new tab)" })).toHaveAttribute("href", /guildId=900000000000000002/);
  const discord = await popup;
  await authorize(discord);
  await expect(notice(page, /isn't in Dice Goblins yet/)).toHaveCount(0, { timeout: 10_000 });
  await expect(header).toContainText("Live in #tavern");
  // The wait had the focus and went with the notice: the line that says how it's doing has it now, not the page.
  await expect(page.locator("main p", { hasText: "Live in #tavern" })).toBeFocused();
});

test("closed or cancelled on Discord: Try again, and the link comes back after a few minutes", async ({ page, context }) => {
  await page.clock.install();
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  const popup = context.waitForEvent("page");
  await page.getByRole("link", { name: /^Add to server/ }).click();
  await (await popup).close();
  await expect(page.getByText("Waiting for Discord…")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Try again/ })).toBeVisible();
  await page.clock.fastForward("05:01");
  await expect(page.getByText("Waiting for Discord…")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Add to server/ })).toBeVisible();
  // And Discord isn't asked again.
  const asked = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(asked);
});

test("Discord is asked about the app's servers only while a page opened for one is waiting", async ({ page, context }) => {
  await page.clock.install();
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  const add = page.getByRole("link", { name: /^Add to server/ });
  await expect(add).toBeVisible();
  const before = await appGuildsCalls(page);
  await page.clock.fastForward(30_000);
  expect(await appGuildsCalls(page)).toBe(before);

  const popup = context.waitForEvent("page");
  await add.click();
  const discord = await popup;
  await page.clock.fastForward(10_000);
  expect(await appGuildsCalls(page)).toBeGreaterThan(before);
  await authorize(discord);
  await page.clock.fastForward(4_000);
  await expect(notice(page, /isn't in Dice Goblins yet/)).toHaveCount(0);
  // It's in: no more asking.
  const joined = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(joined);
});

test("paused: Resume", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  await expect(notice(page, "quizzy is paused. It ignores messages and commands until you resume it.")).toBeVisible();
  await page.getByRole("button", { name: "Resume" }).click();
  await expect(page.getByText("quizzy is answering again")).toBeVisible();
  await expect(notice(page, /is paused/)).toHaveCount(0);
  await expect(page.locator("main > div").first()).toContainText("Live in #bot-playground");
  // The button went with the notice: focus moves to the line that says how it's doing.
  await expect(page.locator("main p", { hasText: "Live in #bot-playground" })).toBeFocused();
});

test("Activity says new rows as they come, not the whole list; the same row twice, and only problems while they're filtered", async ({ page }) => {
  // Every pretend tick (5 s) brings the same use (by kit, the first command).
  await page.addInitScript(() => {
    Math.random = () => 0.1;
  });
  await page.clock.install();
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  const list = page.getByRole("list", { name: "Everything it did" });
  await expect(list).toBeVisible();
  await expect(list).not.toHaveAttribute("aria-live");
  const said = page.getByRole("status").filter({ hasText: /new since you opened this/ });
  await expect(said).toHaveCount(0);
  await page.clock.fastForward(5_000);
  await expect(said).toHaveText("kit used /mochi roll in #dice-tower. 1 new since you opened this.");
  await page.clock.fastForward(5_000);
  await expect(said).toHaveText("kit used /mochi roll in #dice-tower. 2 new since you opened this.");
  // Only problems show: a use that worked isn't news.
  await page.getByRole("button", { name: "1 problem" }).click();
  await page.clock.fastForward(5_000);
  await expect(list).toHaveCount(0);
  await expect(said).toHaveText("kit used /mochi roll in #dice-tower. 2 new since you opened this.");
});

test("Details reads back through the logs, page by page, to the event's", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockLogs=3");
  await page.getByRole("button", { name: "Details" }).click();
  await expect(page.getByRole("list", { name: "Its logs" })).toContainText(/error\s+\/roll failed/i);
  // Its lines were on the second page of three lines.
  expect(await page.evaluate(() => (window as unknown as { mockCalls: Record<string, number> }).mockCalls.logs)).toBeGreaterThanOrEqual(2);
});

test("one notice at a time: a token problem comes before a pause", async ({ page }) => {
  await page.goto("/bots/bot_pebble?mock=problems&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Pause, download or delete" }).click();
  await page.getByRole("switch", { name: "Pause" }).click();
  await expect(page.getByText("pebble is paused", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close window" }).click();
  // The row says so too.
  await expect(page.getByRole("button", { name: "Pause, download or delete" })).toHaveAccessibleDescription("Paused");
  await expect(notice(page, /Discord stopped accepting/)).toBeVisible();
  await expect(notice(page, /ignores messages and commands until you resume it/)).toHaveCount(0);
});

test("Activity: plain rows, commands as people type them, problems with a filter, details and a fix", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  // The mock's live traffic may add rows while this runs; they all work.
  // Regex text filters see the raw spaces between localized JSX nodes.
  const everything = page.getByRole("list", { name: "Everything it did" });
  await expect(everything.getByRole("listitem").filter({ hasText: /^kit\s+used\s+\/mochi\s+roll\s+in\s+#dice-tower/ }).first()).toBeVisible();
  expect(await everything.getByRole("listitem").count()).toBeGreaterThanOrEqual(14);

  const chip = page.getByRole("button", { name: "1 problem" });
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  await chip.click();
  const showing = page.getByRole("button", { name: "Showing 1 problem" });
  await expect(showing).toHaveAttribute("aria-pressed", "true");
  const problems = page.getByRole("list", { name: "Problems" }).getByRole("listitem");
  await expect(problems).toHaveCount(1);
  await expect(problems.first()).toContainText("Failed on /mochi roll for kit in #dice-tower");

  const details = problems.first().getByRole("button", { name: "Details" });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(problems.first()).toContainText("TypeError: Cannot read properties of undefined (reading 'length')");
  await expect(problems.first().getByRole("list", { name: "Its logs" })).toContainText(/error\s+\/roll failed/i);

  await showing.click();
  await expect(chip).toHaveAttribute("aria-pressed", "false");
  expect(await everything.getByRole("listitem").count()).toBeGreaterThanOrEqual(14);

  // Ask camel-builder to fix: the chat opens with the request in its message box.
  await page.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  await expect(page).toHaveURL(/\/$/);
  const message = page.getByRole("combobox", { name: "Message camel-builder" });
  await expect(message).toHaveValue("@mochi the roll command is failing, can you fix it?");
  await expect(message).toBeFocused();
  await expect(page.getByRole("region", { name: "mochi's test channel" })).toBeVisible();
});

test("Activity hides what the bot saw and didn't respond to, until a switch shows it in plain words; nor is it a use", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  // mochi's 14 uses (rows that don't say whether it ignored them, as from an older API, read as before) and, hidden,
  // two messages, a reaction and someone joining that it let be.
  const everything = page.getByRole("list", { name: "Everything it did" });
  await expect(everything.getByRole("listitem").filter({ hasText: /^kit\s+used\s+\/mochi\s+roll\s+in\s+#dice-tower/ }).first()).toBeVisible();
  await expect(everything).not.toContainText("didn't");
  await expect(page.getByText(/^1\d uses$/)).toBeVisible();

  const show = page.getByRole("switch", { name: "Show what it didn't respond to" });
  await expect(show).not.toBeChecked();
  await show.click();
  await expect(show).toBeChecked();
  await expect(everything.getByRole("listitem").filter({ hasText: /^Saw\s+a\s+message,\s+didn't\s+reply\s+in\s+#dice-tower/ })).toHaveCount(2);
  await expect(everything.getByRole("listitem").filter({ hasText: /^Saw\s+a\s+reaction,\s+didn't\s+respond\s+in\s+#dice-tower/ })).toHaveCount(1);
  const joined = everything.getByRole("listitem").filter({ hasText: /^Saw\s+someone\s+join,\s+didn't\s+respond/ });
  await expect(joined).toHaveCount(1);
  // A neutral mark, not the green check: it neither worked nor failed.
  await expect(joined.getByLabel("Didn't respond")).toBeVisible();
  await expect(joined.getByLabel("Worked")).toHaveCount(0);
  await expect(page.getByText(/^1\d uses$/)).toBeVisible();
  // Only problems: never one of these, and no switch, which would do nothing there.
  await page.getByRole("button", { name: "1 problem" }).click();
  await expect(page.getByRole("list", { name: "Problems" })).not.toContainText("didn't");
  await expect(show).toHaveCount(0);
  await page.getByRole("button", { name: "Showing 1 problem" }).click();
  await expect(show).toBeChecked();
  await show.click();
  await expect(everything).not.toContainText("didn't");

  // Off again on the next visit; and a bot that ignored nothing has no switch.
  await page.reload();
  await expect(everything.getByRole("listitem").first()).toBeVisible();
  await expect(show).not.toBeChecked();
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await expect(page.getByRole("list", { name: "Everything it did" })).toBeVisible();
  await expect(show).toHaveCount(0);
});

test("a bot that ignored its newest 60 messages still shows its uses, in Activity and the day's count", async ({ page }) => {
  // mochi was used 2 hours ago; since then, 60 messages it didn't reply to: more than a page of events.
  await page.goto("/bots/bot_mochi?mock=chatty&fast");
  await expect(page.getByText("Last 24 hours")).toBeVisible();
  // 14 uses (and the mock's live traffic may add some).
  await expect(page.getByText(/^1\d uses$/)).toBeVisible();
  const everything = page.getByRole("list", { name: "Everything it did" });
  await expect(everything.getByRole("listitem").filter({ hasText: /^kit\s+used\s+\/mochi\s+roll\s+in\s+#dice-tower/ }).first()).toBeVisible();
  await expect(everything).not.toContainText("didn't");
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
  // Every event: the newest page is only what it ignored.
  await page.getByRole("switch", { name: "Show what it didn't respond to" }).click();
  await expect(everything.getByRole("listitem").filter({ hasText: /^Saw\s+a\s+message,\s+didn't\s+reply\s+in\s+#dice-tower/ }).first()).toBeVisible();
  await expect(page.getByText(/^1\d uses$/)).toBeVisible();
});

test("Activity on a bot's own app shows its commands at the top level", async ({ page }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  const everything = page.getByRole("list", { name: "Everything it did" });
  await expect(everything.getByRole("listitem").filter({ hasText: /^kit\s+used\s+\/ping\s+in\s+#tavern/ }).first()).toBeVisible();
  await expect(everything).toContainText("Failed on /ping for kit in #tavern");
  await expect(everything).not.toContainText("/nimbus");
});

test("Versions (from the second), Channels and Settings", async ({ page }) => {
  await page.goto("/bots/bot_quizzy?mock=seeded&fast");
  await page.getByRole("tab", { name: "Versions" }).click();
  await expect(page.getByText("Version 3")).toBeVisible();
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("bot-playground");
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(page.getByRole("tabpanel").getByLabel("Name", { exact: true })).toHaveValue("quizzy");
  // A single version: no Versions tab.
  await page.goto("/bots/bot_penny?fast");
  await expect(page.getByRole("tab")).toHaveText(["Activity", "Dashboard", "Channels", "Share", "Settings", "Editors"]);
});

test("Add to a channel: when a server's channels don't load, it says why and what to do", async ({ page }) => {
  const pick = async (mode: string, before?: () => Promise<void>) => {
    await page.goto(`/bots/bot_penny?mock=seeded&fast&mockChannels=${mode}`);
    await before?.();
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
    const dialog = page.getByRole("dialog", { name: "Add penny to Discord" });
    await dialog.getByRole("combobox", { name: "Server" }).click();
    await page.getByRole("option", { name: /Cozy Corner/ }).click();
    return dialog;
  };

  // Rate limited for a moment: the app asks again by itself (a 429 whose wait is 10 s or less), and the channels come.
  let dialog = await pick("limited");
  await dialog.getByRole("combobox", { name: "Channel" }).click();
  await expect(page.getByRole("option", { name: "general" })).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);

  // Rate limited for longer (the server's 429 with a Retry-After past 10 s): no asking again by itself, but why, and
  // Try again brings the channels.
  dialog = await pick("limited", () =>
    page.evaluate(() => {
      const { api } = window as unknown as MockWindow;
      const channels = api.channels;
      api.channels = async (...args) => {
        api.channels = channels;
        // The mock's own 429 (mockChannels=limited), sent on as a 30 s one.
        const limited = await channels(...args).catch((error: Error) => error);
        const ApiError = limited.constructor as new (status: number, code: string, message: string, retryAfter: number) => Error;
        throw new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 30 s", 30);
      };
    }),
  );
  await expect(dialog.getByRole("alert")).toContainText("Discord asked us to slow down. Try again in 30 s.");
  await dialog.getByRole("button", { name: "Try again" }).click();
  await dialog.getByRole("combobox", { name: "Channel" }).click();
  await expect(page.getByRole("option", { name: "general" })).toBeVisible();

  // No text channels: says so, and that forums don't work yet.
  dialog = await pick("empty");
  await expect(dialog.getByRole("alert")).toContainText("Cozy Corner has no text channels camel bots can see");
  await expect(dialog.getByRole("alert")).toContainText("a voice bot joins voice channels with its /join command");

  // Kicked from the server since the list loaded: the server shows Install again.
  dialog = await pick("gone");
  await expect(dialog.getByRole("button", { name: "Install in Cozy Corner" })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toHaveCount(0);
});

test("an own app's client secret makes Add to Discord one Discord screen for its bot too", async ({ page }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  // Without it, Add to Discord picks here.
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await expect(page.getByRole("dialog", { name: /Add nimbus to/ })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  // Optional, so its steps on Discord's developer site wait in a row's window, like the tab's other rows.
  const row = panel.getByRole("button", { name: "Add to Discord in one screen", exact: true });
  await expect(row).toHaveAccessibleDescription("Optional. Without it, Add to Discord still works, and you pick the channel here. The same secret lets nimbus's dashboard open inside Discord.");
  await expect(page.getByRole("textbox", { name: /\/auth\/install\/callback$/ })).toHaveCount(0);
  await row.click();
  const steps = page.getByRole("dialog", { name: "Add to Discord in one screen" });
  await expect(steps.getByRole("textbox", { name: /\/auth\/install\/callback$/ })).toBeVisible();
  await expect(steps.getByRole("link", { name: /'s OAuth2 page \(opens in a new tab\)/ })).toHaveAttribute("href", /\/oauth2$/);
  const secret = steps.getByLabel(/'s Client Secret$/);
  await secret.fill("wrong-secret-0123456789");
  await steps.getByRole("button", { name: "Save", exact: true }).click();
  // Said once, under the box it was typed in.
  await expect(steps.getByRole("alert")).toContainText("Discord didn't accept that secret");
  await secret.fill("the-right-secret-0123456789");
  await steps.getByRole("button", { name: "Save", exact: true }).click();
  // On: the window closes, and Turn off has the focus where the row was.
  await expect(steps).toHaveCount(0);
  await expect(panel).toContainText("Discord's own screen picks the server. Then you pick the channel here for nimbus. The same secret lets nimbus's dashboard open inside Discord.");
  await expect(panel.getByRole("button", { name: "Turn off" })).toBeFocused();

  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await expect(page).toHaveURL(/\/mock-discord\/install\?bot=bot_nimbus/);
  await chooseServer(page, "Dice Goblins");
  await page.getByRole("button", { name: "Authorize" }).click();
  const pick = page.getByRole("dialog", { name: "Where should nimbus work?" });
  await pick.getByRole("combobox", { name: "Channel" }).click();
  await page.getByRole("option", { name: /dice-tower/ }).click();
  await pick.getByRole("button", { name: "Add nimbus to #dice-tower" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /nimbus is live in #dice-tower/ })).toBeVisible();
});

const COZY = "900000000000000001";
const DICE = "900000000000000002";
const STUDY = "900000000000000003";
/** Its own app joins a server, as the invite link on Discord's screen does in another tab. */
const appJoins = (page: Page, botId: string, ...guilds: string[]) =>
  page.evaluate(async ([botId, ...guilds]) => {
    const { api } = window as unknown as MockWindow;
    const appId = (await api.bot(botId!)).app!.id;
    const key = "camel-bots:mock:app-installs";
    const all = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, string[]>;
    localStorage.setItem(key, JSON.stringify({ ...all, [appId]: [...(all[appId] ?? []), ...guilds] }));
  }, [botId, ...guilds]);
/** Share's invite link, followed: Discord's screen stays out of the test. */
const followInvite = async (page: Page, context: BrowserContext) => {
  await context.route("https://discord.com/**", (route) => route.fulfill({ body: "Discord" }));
  await page.getByRole("tab", { name: "Share" }).click();
  await expect(page.getByText("After you add it, come back to this tab.")).toBeVisible();
  // "Let people use" names the link for its app (#738) and shows it without its https://; it still goes to Discord's
  // add screen.
  const invite = page.getByRole("link", { name: "Nimbus's link" });
  await expect(invite).toHaveAttribute("href", /^https:\/\/discord\.com\/oauth2\/authorize/);
  const popup = context.waitForEvent("page");
  await invite.click();
  await (await popup).close();
};

test("the invite link: once its app joins a server, the page moves on to picking a channel there", async ({ page, context }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await followInvite(page, context);
  const waiting = page.getByRole("dialog");
  await expect(waiting.getByText(/^Waiting\s+for\s+\w+\s+to\s+join\s+a\s+server/)).toBeVisible();

  await appJoins(page, "bot_nimbus", COZY);
  const pick = page.getByRole("dialog", { name: "Where should nimbus work?" });
  await expect(pick.getByRole("status")).toContainText("Cozy Corner", { timeout: 10_000 });
  await expect(pick.getByText(/^Waiting for/)).toHaveCount(0);
  // A channel is picked already, and adding it is what answers camel-builder's card too.
  await pick.getByRole("button", { name: /^Add nimbus to #/ }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /nimbus is live in #/ })).toBeVisible();
});

test("the invite link: a server its app was in already doesn't count, and one added after it does", async ({ page, context }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await appJoins(page, "bot_nimbus", DICE);
  await followInvite(page, context);
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText(/^Waiting\s+for\s+\w+\s+to\s+join\s+a\s+server/)).toBeVisible();
  // Asked several times over: still waiting, on no server.
  const asked = await appGuildsCalls(page);
  await expect.poll(() => appGuildsCalls(page), { timeout: 15_000 }).toBeGreaterThan(asked + 1);
  await expect(dialog.getByText(/^Waiting\s+for\s+\w+\s+to\s+join\s+a\s+server/)).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Where should nimbus work?" })).toHaveCount(0);

  await appJoins(page, "bot_nimbus", STUDY);
  await expect(page.getByRole("dialog", { name: "Where should nimbus work?" }).getByRole("status")).toContainText("Study Hall", { timeout: 10_000 });
});

test("the invite link: of two servers added, the page takes one, and the other can be picked instead", async ({ page, context }) => {
  await page.goto("/bots/bot_nimbus?mock=problems&fast");
  await followInvite(page, context);
  await expect(page.getByRole("dialog").getByText(/^Waiting\s+for\s+\w+\s+to\s+join\s+a\s+server/)).toBeVisible();
  await appJoins(page, "bot_nimbus", COZY, DICE);
  const pick = page.getByRole("dialog", { name: "Where should nimbus work?" });
  await expect(pick.getByRole("status")).toContainText("Cozy Corner", { timeout: 10_000 });
  await pick.getByRole("button", { name: "Wrong server? Pick another" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Dice Goblins/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^Install|^Add \w+ to Dice Goblins/ })).toHaveCount(0);
});

test("Add to Discord on an own app: a server added any way moves on, and Discord isn't asked once it's closed or too long", async ({ page }) => {
  await page.clock.install();
  // As camel-builder's card opens it.
  await page.goto("/bots/bot_nimbus?mock=problems&fast&pick=1");
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("combobox", { name: "Server" })).toBeVisible();
  await page.clock.fastForward(1_000);
  const before = await appGuildsCalls(page);
  await page.clock.fastForward(10_000);
  expect(await appGuildsCalls(page)).toBeGreaterThan(before);

  // Nothing added for a few minutes: it stops asking.
  await page.clock.fastForward("05:01");
  const stopped = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(stopped);

  // Closed, nothing is asked; opened again, it watches again, and moves on.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  const closed = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(closed);

  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await expect(dialog.getByRole("combobox", { name: "Server" })).toBeVisible();
  await page.clock.fastForward(4_000);
  await appJoins(page, "bot_nimbus", COZY);
  await page.clock.fastForward(4_000);
  await expect(page.getByRole("dialog", { name: "Where should nimbus work?" }).getByRole("status")).toContainText("Cozy Corner");
  // Moved on: no more asking.
  const moved = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(moved);
});

test("Add to Discord on an own app: once it stops asking, the wait says Check again instead of spinning, and that finds the server", async ({ page, context }) => {
  await page.clock.install();
  await context.route("https://discord.com/**", (route) => route.fulfill({ body: "Discord" }));
  await page.goto("/bots/bot_nimbus?mock=problems&fast&pick=1");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Cozy Corner/ }).click();
  // Long enough that the asking from when it opened is over: it counts from the click.
  await page.clock.fastForward("04:00");
  const popup = context.waitForEvent("page");
  await dialog.getByRole("button", { name: /^Add .+ to Cozy Corner$/ }).click();
  await (await popup).close();
  const waiting = dialog.getByText(/^Waiting\s+for\s+.+\s+to\s+join…/);
  await expect(waiting).toBeVisible();
  await page.clock.fastForward("04:00");
  await expect(waiting).toBeVisible();

  // Nothing joined for a few minutes: it stops asking, and says so.
  await page.clock.fastForward("01:01");
  await expect(waiting).toHaveCount(0);
  await expect(dialog.getByText("Approved it in Discord?")).toBeVisible();
  const stopped = await appGuildsCalls(page);
  await page.clock.fastForward(60_000);
  expect(await appGuildsCalls(page)).toBe(stopped);

  // Approved since: Check again asks, and it moves on to the channel.
  await appJoins(page, "bot_nimbus", COZY);
  await dialog.getByRole("button", { name: "Check again" }).click();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toBeVisible();
});

test("All channels: one of two cards in Add to a channel, picked after a warning of what it reads and costs, then one row for the server", async ({ page }) => {
  const shots = process.env.ALL_CHANNELS_SHOTS;
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  const open = async () => {
    await page.getByRole("tab", { name: "Channels" }).click();
    await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
    const dialog = page.getByRole("dialog", { name: "Add mochi to another channel" });
    await dialog.getByRole("combobox", { name: "Server" }).click();
    await page.getByRole("option", { name: /Cozy Corner/ }).click();
    return dialog;
  };
  const dialog = await open();
  // Both cards show: One channel picked, with a channel suggested in its picker.
  const one = dialog.getByRole("radiogroup", { name: "Channel" }).getByRole("radio", { name: /^One channel/ });
  const every = dialog.getByRole("radiogroup", { name: "Channel" }).getByRole("radio", { name: /^All channels/ });
  await expect(one).toBeChecked();
  await expect(one).toContainText("It reads messages and answers there.");
  await expect(every).not.toBeChecked();
  await expect(every).toContainText("Every channel camel bots can see in Cozy Corner, new ones too.");
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toContainText("general");
  await expect(dialog.getByRole("button", { name: "Add mochi to #general" })).toBeEnabled();
  await expect(dialog.getByRole("note")).toHaveCount(0);
  if (shots) await page.waitForTimeout(400).then(() => dialog.screenshot({ path: `${shots}/1-cards.png` }));

  // All channels: the picker goes, the warning shows, and the button says so.
  await every.click();
  await expect(every).toBeChecked();
  await expect(one).not.toBeChecked();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toHaveCount(0);
  await expect(dialog.getByRole("note")).toContainText("mochi reads every message in every channel camel bots can view in Cozy Corner, channels made later too.");
  await expect(dialog.getByRole("note")).toContainText("its AI uses its owner’s shared free AI, then their credits");
  await expect(dialog.getByRole("note")).toContainText("It takes the place of the channels it's in there.");
  await expect(dialog.getByText(/^Private channels camel bots can't view stay unheard/)).toBeVisible();
  // Back to One channel by the arrow keys: the channel picked there is still picked; and over again.
  await expect(every).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(one).toBeChecked();
  await expect(one).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Add mochi to #general" })).toBeEnabled();
  await page.keyboard.press("ArrowDown");
  await expect(every).toBeChecked();
  if (shots) await dialog.screenshot({ path: `${shots}/2-warning.png` });
  await dialog.getByRole("button", { name: "Add mochi to all channels" }).click();
  const done = page.getByRole("dialog");
  await expect(done.getByRole("heading", { name: /mochi is live in all channels/ })).toBeVisible();
  await expect(done).toContainText("Of Cozy Corner, new ones too.");
  if (shots) await done.screenshot({ path: `${shots}/3-done.png` });
  await done.getByRole("button", { name: "Back to builder" }).click();
  const row = page.getByRole("list", { name: "Its channels" }).getByRole("listitem").filter({ hasText: "All channels" });
  await expect(row).toContainText("Cozy Corner: every channel it can view, new ones too");
  if (shots) await page.getByRole("tabpanel").screenshot({ path: `${shots}/4-channels.png` });

  // In that server now, All channels can't be picked again, and arrows stay on One channel.
  const again = await open();
  await expect(every).toBeDisabled();
  await expect(every).toContainText("It's in every channel here already.");
  await expect(every).not.toContainText("Every channel camel bots can see");
  await expect(one).toBeChecked();
  await one.focus();
  await page.keyboard.press("ArrowDown");
  await expect(one).toBeChecked();
  await expect(again.getByRole("button", { name: /^Add mochi/ })).toBeDisabled();
  await again.getByRole("button", { name: "Close" }).click();

  // Every channel there is taken; removing All channels takes it out of the server.
  await row.getByRole("button", { name: "Remove from Cozy Corner" }).click();
  await expect(row).toHaveCount(0);
});

test("a voice bot that reads no channel starts on All channels in Add to a channel, which costs nothing; One channel suggests one", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=voice&fast");
  await page.getByRole("tab", { name: "Channels" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Add to a channel" }).click();
  const dialog = page.getByRole("dialog", { name: "Add penny to Discord" });
  await dialog.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("option", { name: /Cozy Corner/ }).click();
  const every = dialog.getByRole("radio", { name: /^All channels/ });
  await expect(every).toBeChecked();
  await expect(dialog.getByRole("note")).toContainText("penny reads no channel's messages, so this costs nothing");
  await expect(dialog.getByRole("button", { name: "Add penny to all channels" })).toBeEnabled();
  // One channel instead: a channel suggested in its picker, and All channels doesn't come back by itself.
  await dialog.getByRole("radio", { name: /^One channel/ }).click();
  await expect(dialog.getByRole("combobox", { name: "Channel" })).toContainText("general");
  await expect(dialog.getByRole("button", { name: "Add penny to #general" })).toBeEnabled();
  await expect(every).not.toBeChecked();
  await expect(dialog.getByRole("note")).toHaveCount(0);
});

test("a voice bot that reads no channel: no channel to pick, every channel, and what to do next in a call", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=voice&fast");
  await page.getByRole("banner").getByRole("button", { name: "Add to Discord" }).click();
  await chooseServer(page, "Dice Goblins");
  await page.getByRole("button", { name: "Authorize" }).click();

  const done = page.getByRole("dialog");
  await expect(done.getByRole("heading", { name: /penny is live in Dice Goblins/ })).toBeVisible();
  await expect(done).toContainText("It's a voice bot, so it needs no text channel: its commands work in every channel there.");
  await expect(done.getByLabel("Server: Dice Goblins")).toBeVisible();
  // The steps, in order, from its code: join a call, unmute, its join command, its name first.
  const steps = done.getByRole("region", { name: "Talk to it in a voice call" }).getByRole("listitem");
  await expect(steps).toHaveCount(4);
  await expect(steps.nth(0)).toContainText("Join a voice channel");
  await expect(steps.nth(1)).toContainText("mic isn't muted");
  await expect(steps.nth(2)).toContainText("Type /penny join");
  await expect(steps.nth(3)).toContainText('Start with its name: "Penny, …"');
  await done.getByRole("button", { name: "Back to builder" }).click();
  await expect(page.locator("main > div").first()).toContainText("all channels");
  // The install's every channel, not the owner's: its Channels row says it reads none.
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("Dice Goblins: its commands work everywhere; it reads no channel");
});

test("a voice bot in every channel by the install whose code reads messages now: the page asks to pick its channels, with the same picker", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=voice-reads&fast");
  const notice = page.getByRole("status").filter({ hasText: "penny went into Dice Goblins as a voice bot, reading no channel. It reads messages now, but gets none there until you pick its channels." });
  await expect(notice).toBeVisible();
  await notice.getByRole("button", { name: "Pick channels" }).click();
  const pick = page.getByRole("dialog", { name: "Where should penny work?" });
  await expect(pick).toContainText("penny went in as a voice bot, reading no channel.");
  // Every channel is free to pick (the install's All channels takes none), and one is picked already.
  await expect(pick.getByRole("combobox", { name: "Channel" })).toContainText("tavern");
  await pick.getByRole("button", { name: "Add penny to #tavern" }).click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: /penny is live in #tavern/ })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Back to builder" }).click();
  await expect(notice).toHaveCount(0);
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(page.getByRole("tabpanel")).toContainText("#tavern");
  await expect(page.getByRole("tabpanel")).not.toContainText("it reads no channel");
});

/** Kit 2 on the mock's moderation page (`?mockPages=kit2`): 1,240 cases, 300 people, a raid on, a ban the bot refuses. */
const moderation = async (page: Page) => {
  await page.goto("/bots/bot_mochi/dashboard?page=moderation&mock=seeded&fast&mockPages=kit2");
  await expect(page.getByRole("heading", { name: "Moderation", level: 2 })).toBeVisible();
};
/** A dialog's own buttons, for keyboard checks. */
const focusedText = (page: Page) => page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");

test("kit 2: a Ban with a reason and a pick is refused in place and keeps what was typed; a warning lands in the record", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "People" }).click();
  const mika = page.getByRole("tabpanel", { name: "People" }).getByRole("button", { name: "mika", exact: true });
  await mika.click();
  const record = page.getByRole("dialog", { name: "Member" });
  await expect(record).toBeVisible();
  await expect(record.getByText("Timed out for 58 more minutes.")).toBeVisible();
  await record.getByRole("button", { name: "Ban", exact: true }).click();
  const ban = page.getByRole("alertdialog", { name: "Ban mika?" });
  await expect(ban).toBeVisible();
  await expect(ban.getByText("They can't join again until the ban ends or you undo it.")).toBeVisible();
  // The first field has the focus; "How long" is a line of cells, "Delete their messages" a drop-down.
  const reason = ban.getByRole("textbox", { name: "Reason" });
  await expect(reason).toBeFocused();
  await reason.fill("Third scam link this month");
  // A cell is pressed by its words; the radio inside it is the keyboard's.
  await ban.locator("label", { hasText: "7 days" }).click();
  await expect(ban.getByRole("radio", { name: "7 days" })).toBeChecked();
  await ban.getByRole("combobox", { name: "Delete their messages" }).click();
  await page.getByRole("option", { name: "The last hour" }).click();
  await ban.getByRole("button", { name: "Ban", exact: true }).click();
  // The bot's own words, in red over the buttons. The window stays and the fields keep their values.
  await expect(ban.getByRole("alert")).toContainText("Discord won't let the bot ban mika.");
  await expect(reason).toHaveValue("Third scam link this month");
  await expect(ban.getByRole("radio", { name: "7 days" })).toBeChecked();
  await ban.getByRole("button", { name: "Go back" }).click();
  await expect(ban).toHaveCount(0);
  await expect(record.getByRole("button", { name: "Ban", exact: true })).toBeFocused();

  await record.getByRole("button", { name: "Warn", exact: true }).click();
  const warn = page.getByRole("alertdialog", { name: "Warn mika?" });
  await warn.getByRole("button", { name: "Warn", exact: true }).click();
  await expect(warn.getByText("This field is required.")).toBeVisible();
  await warn.getByRole("textbox", { name: "Reason" }).fill("Spamming invites in #general");
  await warn.getByRole("button", { name: "Warn", exact: true }).click();
  await expect(warn).toHaveCount(0);
  // The window stays open and shows the new case in the record.
  await expect(record.getByText("Spamming invites in #general")).toBeVisible();
  await record.getByRole("button", { name: "Close window" }).click();
  await expect(record).toHaveCount(0);
  await expect(mika).toBeFocused();
});

test("kit 2: History searches, filters and pages, and No matches has a way back", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "History" }).click();
  const history = page.getByRole("tabpanel", { name: "History" });
  await expect(history.getByText("Showing 1–10 of 1,240")).toBeVisible();
  await history.getByRole("button", { name: "Next" }).click();
  await expect(history.getByText("Showing 11–20 of 1,240")).toBeVisible();
  await history.getByRole("button", { name: "Page 3", exact: true }).click();
  await expect(history.getByText("Showing 21–30 of 1,240")).toBeVisible();
  await expect(history.getByRole("button", { name: "Page 3", exact: true })).toHaveAttribute("aria-current", "page");
  await history.getByRole("button", { name: "Back" }).click();
  await expect(history.getByText("Showing 11–20 of 1,240")).toBeVisible();
  // A search goes back to page one.
  const search = history.getByRole("searchbox", { name: "Search by name, ID or case number" });
  await search.fill("mika");
  await expect(history.getByText("Showing 1–10 of 1,240")).toHaveCount(0);
  await expect(history.getByRole("listitem").first()).toContainText("mika");
  // A filter keeps the search and goes back to page one.
  await history.getByRole("combobox", { name: "What happened" }).click();
  await page.getByRole("option", { name: "Warned" }).click();
  await expect(search).toHaveValue("mika");
  await search.fill("zzzz nobody");
  await expect(history.getByText("No matches.")).toBeVisible();
  await history.getByRole("button", { name: "Show everything" }).click();
  await expect(search).toHaveValue("");
  await expect(history.getByText("Showing 1–10 of 1,240")).toBeVisible();
});

test("kit 2: keyboard only, a row's window, a confirm on top, and focus back each time", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  const opener = appeals.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Accept" }) }).first().locator(".dash-open");
  await opener.focus();
  await page.keyboard.press("Enter");
  const window = page.getByRole("dialog", { name: "Case" });
  await expect(window).toBeVisible();
  await expect(window).toBeFocused();
  // Its record comes a moment after it opens (the mock's 30ms, about 90ms on the dev server), and until then the cross
  // is its only stop: the dialog keeps Tab on it. Thirty presses can all land in that moment (2-6ms each), so the
  // footer is waited for first. Then Tab goes through the window and reaches it.
  await expect(window.getByRole("button", { name: "Accept", exact: true })).toBeVisible();
  let reached = false;
  for (let i = 0; i < 30 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = (await focusedText(page)) === "Accept";
  }
  expect(reached).toBe(true);
  await page.keyboard.press("Enter");
  const confirm = page.getByRole("alertdialog", { name: "Accept this appeal?" });
  await expect(confirm).toBeVisible();
  // Its first field has the focus.
  await expect(confirm.getByRole("textbox", { name: "A note for them" })).toBeFocused();
  // Escape closes the top window only, and focus goes back to the button that opened it.
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(window).toBeVisible();
  // Radix gives the focus back a moment after the confirm has gone.
  await expect.poll(() => focusedText(page)).toBe("Accept");
  await page.keyboard.press("Escape");
  await expect(window).toHaveCount(0);
  await expect(opener).toBeFocused();
});

/**
 * Counts the confirm windows that open from now on: one that opens and closes at once leaves no other trace. The
 * dialog puts each one straight into the page's body.
 */
const countConfirms = (page: Page) => page.evaluate(() => {
  const seen = window as unknown as { confirms: number };
  seen.confirms = 0;
  new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) if (node instanceof Element && node.matches('[role="alertdialog"]')) seen.confirms++;
  }).observe(document.body, { childList: true });
});
const confirmsOpened = (page: Page) => page.evaluate(() => (window as unknown as { confirms: number }).confirms);

test("kit 2: Escape the moment a confirm opens over a row's window closes the confirm alone", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  const opener = appeals.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Accept" }) }).first().locator(".dash-open");
  await opener.click();
  const record = page.getByRole("dialog", { name: "Case" });
  const accept = record.getByRole("button", { name: "Accept", exact: true });
  await accept.focus();
  // A fast keyboard: the dialog makes a new window the top one only after the next paint, and this Escape comes first.
  await countConfirms(page);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect(await confirmsOpened(page)).toBe(1);
  await expect(record).toBeVisible();
  await expect(accept).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(record).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("a confirm on a page closes on Escape, the moment it opens too, and focus goes back to its button", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&page=tickets");
  const close = page.getByRole("button", { name: "Close ticket", exact: true }).first();
  const confirm = page.getByRole("alertdialog", { name: "Close ticket" });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(close).toBeFocused();
  await countConfirms(page);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  expect(await confirmsOpened(page)).toBe(1);
  await expect(close).toBeFocused();
  await expect(page.getByRole("button", { name: "Close ticket", exact: true })).toHaveCount(3);
});

/** Every method call that reached the mock, a repeated call id included (mock/pages.ts `countPageCall`). */
const pageCalls = (page: Page) => page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.pageCall ?? 0);
/**
 * Two presses in one go, the second before React has drawn anything of the first: whether the button said it was busy
 * by then. It never has, so only a guard set at once (not React's state) can stop the second.
 */
const pressTwice = (button: Locator) => button.evaluate(el => {
  (el as HTMLElement).click();
  const busy = el.getAttribute("aria-busy");
  (el as HTMLElement).click();
  return busy;
});
/** A row of the open tab's list, while a window over it hides it from the accessibility tree. */
const listRows = (page: Page) => page.locator(".dash-tab-panel .dash-list > li");

test("kit 2: after an action a list on its second page stays there and shows the change", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "History" }).click();
  const history = page.getByRole("tabpanel", { name: "History" });
  await history.getByRole("button", { name: "Next" }).click();
  await expect(history.getByText("Showing 11–20 of 1,240")).toBeVisible();
  const row = history.getByRole("listitem").filter({ hasText: "Case 1230" });
  await expect(row).toContainText("Message removed");
  await expect(row).not.toContainText("Undone");
  await row.locator(".dash-open").click();
  const window = page.getByRole("dialog", { name: "Case" });
  await expect(window.getByRole("heading", { name: "Removed by warden" })).toBeVisible();
  await window.getByRole("button", { name: "Undo", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Undo this?" });
  await confirm.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  // The window's own fetch ran again: the case says it was undone, and Undo has gone.
  await expect(window.getByText("Undone by Rowan just now.")).toBeVisible();
  await expect(window.getByRole("button", { name: "Undo", exact: true })).toHaveCount(0);
  await window.getByRole("button", { name: "Close window" }).click();
  await expect(window).toHaveCount(0);
  // The list fetched its page again, the second, and the row there has changed.
  await expect(history.getByText("Showing 11–20 of 1,240")).toBeVisible();
  await expect(history.getByRole("button", { name: "Page 2", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(row).toContainText("Undone");
});

test("kit 2: a row's window stays open, with its head, when the row leaves its list", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  await expect(appeals.getByRole("listitem")).toHaveCount(3);
  await appeals.getByRole("listitem").filter({ hasText: "Case 1226" }).locator(".dash-open").click();
  const window = page.getByRole("dialog", { name: "Case" });
  const head = window.getByRole("heading", { name: "Banned by Rowan" });
  await expect(head).toBeVisible();
  await window.getByRole("button", { name: "Accept", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Accept this appeal?" });
  await confirm.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  // Under the window the list has fetched again, without the answered appeal.
  await expect(listRows(page)).toHaveCount(2);
  await expect(listRows(page).filter({ hasText: "Case 1226" })).toHaveCount(0);
  // The window is still the case's, with its head; its own data says the appeal is answered.
  await expect(window).toBeVisible();
  await expect(head).toBeVisible();
  await expect(window.getByRole("button", { name: "Accept", exact: true })).toHaveCount(0);
  await expect(window.getByText("Accepted by Rowan just now.").first()).toBeVisible();
  await window.getByRole("button", { name: "Close window" }).click();
  await expect(window).toHaveCount(0);
  await expect(appeals.getByRole("listitem")).toHaveCount(2);
});

test("kit 2: a window whose row has left its list gives the focus to the list's first row, not to the row in its place", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  const rows = appeals.getByRole("listitem");
  await expect(rows).toHaveText([/Case 1226/, /Case 1225/, /Case 1224/]);
  // The second row's window, from the keyboard. Accepting its appeal takes the row out of the list.
  await rows.nth(1).locator(".dash-open").focus();
  await page.keyboard.press("Enter");
  const window = page.getByRole("dialog", { name: "Case" });
  await expect(window).toBeVisible();
  await window.getByRole("button", { name: "Accept", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Accept this appeal?" });
  await confirm.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(listRows(page)).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(window).toHaveCount(0);
  // Case 1224 is in the second place now, but the focus is on the first row's name, with the keyboard's ring.
  await expect(rows).toHaveText([/Case 1226/, /Case 1224/]);
  const first = rows.first().locator(".dash-open");
  await expect(first).toBeFocused();
  expect(await first.evaluate(el => el.matches(":focus-visible"))).toBe(true);
  // The same with the mouse, and then no ring.
  await first.click();
  await expect(window).toBeVisible();
  await window.getByRole("button", { name: "Accept", exact: true }).click();
  await confirm.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(listRows(page)).toHaveCount(1);
  await window.getByRole("button", { name: "Close window" }).click();
  await expect(window).toHaveCount(0);
  await expect(rows).toHaveText([/Case 1224/]);
  await expect(first).toBeFocused();
  expect(await first.evaluate(el => el.matches(":focus-visible"))).toBe(false);
});

/**
 * The mock's Follow-ups page (`?mockPages=fixtures`, mock/pages.ts): members three to a page, each row with a form for
 * a note (a note puts its member first), and a list of one whose window's Done takes its row out.
 */
const followUps = async (page: Page) => {
  await page.goto("/bots/bot_mochi/dashboard?page=follow-ups&mock=seeded&fast&mockPages=fixtures");
  await expect(page.getByRole("heading", { name: "Follow-ups", level: 2 })).toBeVisible();
  const members = page.getByRole("region", { name: "Members" });
  const rows = members.getByRole("listitem");
  const row = (name: string) => rows.filter({ has: page.getByText(name, { exact: true }) });
  return { members, rows, row, note: (name: string) => row(name).getByRole("textbox", { name: "Note" }) };
};

test("kit 2: what is typed in a row's form stays with its row: another page's rows start fresh", async ({ page }) => {
  const { members, rows, note } = await followUps(page);
  await expect(rows).toHaveText([/Ada/, /Bex/, /Cal/]);
  await note("Ada").fill("Asked about roles");
  await members.getByRole("button", { name: "Next" }).click();
  await expect(rows).toHaveText([/Dax/, /Eli/, /Fern/]);
  // Page two's rows are other members: none of them has the words typed on page one.
  for (const name of ["Dax", "Eli", "Fern"]) await expect(note(name)).toHaveValue("");
  // Ada's row left the list with its page, so back on page one it is drawn again, fresh: the words went with it.
  await members.getByRole("button", { name: "Back" }).click();
  await expect(rows).toHaveText([/Ada/, /Bex/, /Cal/]);
  await expect(note("Ada")).toHaveValue("");
});

test("kit 2: a list that reorders under a row's typed form keeps the words on their row", async ({ page }) => {
  const { rows, row, note } = await followUps(page);
  await expect(rows).toHaveText([/Ada/, /Bex/, /Cal/]);
  await note("Ada").fill("Asked about roles");
  await note("Cal").fill("Said hello");
  await row("Cal").getByRole("button", { name: "Add", exact: true }).click();
  // A note puts its member first: Cal goes up, Ada and Bex down one, and Ada's words go with her.
  await expect(rows).toHaveText([/Cal/, /Ada/, /Bex/]);
  await expect(row("Cal")).toContainText("Last note: Said hello");
  await expect(note("Ada")).toHaveValue("Asked about roles");
  await expect(note("Cal")).toHaveValue("");
  await expect(note("Bex")).toHaveValue("");
});

test("kit 2: a Button's window keeps the row it opened from when a refetch puts a row with the same id in its place", async ({ page }) => {
  await followUps(page);
  // Two strikes whose rows repeat an id (a maker's slip: the member's id, not the strike's), each with a Ban window.
  // Seen through CSS, not roles: a window over the page hides it from the accessibility tree.
  const strikes = page.locator('section[aria-label="Strikes"]');
  const rows = strikes.locator(".dash-list > li");
  await expect(rows).toHaveText([/Jo · case 41/, /Lu · case 40/]);
  await rows.filter({ hasText: "Jo · case 41" }).getByRole("button", { name: "Ban", exact: true }).click();
  const ban = page.getByRole("alertdialog", { name: "Ban Jo?" });
  await expect(ban).toBeVisible();
  // While it is open another call ends, and the page fetches its data again: a strike with the same id comes in at the
  // top, where Jo's row was. (The page's own "Add strike" is pressed from code, under the window.)
  await strikes.locator("button", { hasText: "Add strike" }).evaluate(el => (el as HTMLElement).click());
  await expect(rows).toHaveText([/Kit · case 42/, /Jo · case 41/, /Lu · case 40/]);
  // The window still asks about Jo, and its press acts on Jo's strike: case 41 leaves, Kit's stays.
  await expect(ban).toBeVisible();
  await expect(page.getByRole("alertdialog", { name: "Ban Kit?" })).toHaveCount(0);
  await ban.getByRole("button", { name: "Ban", exact: true }).click();
  await expect(ban).toHaveCount(0);
  await expect(rows).toHaveText([/Kit · case 42/, /Lu · case 40/]);
});

test("kit 2: a window whose row has left its list, empty now, gives the focus to the list's title", async ({ page }) => {
  await followUps(page);
  await page.getByRole("region", { name: "Waiting" }).getByRole("button", { name: "Hana", exact: true }).focus();
  await page.keyboard.press("Enter");
  const window = page.getByRole("dialog", { name: "Waiting" });
  await expect(window.getByRole("heading", { name: "Hana" })).toBeVisible();
  await window.getByRole("button", { name: "Done", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Nobody waiting")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(window).toHaveCount(0);
  // The list's title has the focus, with the app's ring for the keyboard.
  const title = page.getByRole("heading", { name: "Waiting", level: 3 });
  await expect(title).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "solid");
  await expect(title).toHaveCSS("outline-width", "2px");
  // It is not a control: Tab goes on from it, and it is not a stop to come back to.
  await page.keyboard.press("Tab");
  await expect(title).not.toBeFocused();
  await expect(title).not.toHaveAttribute("tabindex");
});

test("kit 2: a row's Button asks in its own window and does not open the row's", async ({ page }) => {
  await moderation(page);
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  const row = appeals.getByRole("listitem").filter({ hasText: "Case 1226" });
  const window = page.getByRole("dialog", { name: "Case" });
  await row.getByRole("button", { name: "Accept", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Accept this appeal?" });
  await expect(confirm).toBeVisible();
  await expect(window).toHaveCount(0);
  // Presses inside the confirm reach the row through React's portal, and still open nothing.
  await confirm.getByRole("textbox", { name: "A note for them" }).click();
  await confirm.getByRole("button", { name: "Go back" }).click();
  await expect(confirm).toHaveCount(0);
  await expect(window).toHaveCount(0);
  // The rest of the row does open it.
  await row.getByText("I was banned after sharing the trade link.").click();
  await expect(window).toBeVisible();
  await expect(window.getByRole("heading", { name: "Banned by Rowan" })).toBeVisible();
});

test("kit 2: two presses at once send one call, from a Button with no window and from a Button's window", async ({ page }) => {
  await moderation(page);
  const open = page.locator(".dash-stat").filter({ hasText: "Needs a look" }).locator(".dash-stat-value");
  await expect(open).toHaveText("12");
  // A Button with no window calls at once.
  let before = await pageCalls(page);
  expect(await pressTwice(page.getByRole("tabpanel", { name: "Needs a look" }).getByRole("button", { name: "Right call", exact: true }).first())).toBeNull();
  await expect(open).toHaveText("11");
  expect(await pageCalls(page)).toBe(before + 1);
  // A Button's window calls from its action.
  await page.getByRole("tab", { name: "Appeals" }).click();
  const appeals = page.getByRole("tabpanel", { name: "Appeals" });
  await expect(appeals.getByRole("listitem")).toHaveCount(3);
  await appeals.getByRole("listitem").filter({ hasText: "Case 1226" }).getByRole("button", { name: "Accept", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "Accept this appeal?" });
  before = await pageCalls(page);
  expect(await pressTwice(confirm.getByRole("button", { name: "Accept", exact: true }))).toBeNull();
  await expect(confirm).toHaveCount(0);
  await expect(appeals.getByRole("listitem")).toHaveCount(2);
  expect(await pageCalls(page)).toBe(before + 1);
});

test("two presses at once on a Form send one call: its button opens one confirm, and the confirm's action calls once", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&page=tickets");
  const close = page.getByRole("button", { name: "Close ticket", exact: true });
  await expect(close).toHaveCount(3);
  const before = await pageCalls(page);
  expect(await pressTwice(close.first())).toBeNull();
  const confirm = page.getByRole("alertdialog", { name: "Close ticket" });
  await expect(confirm).toHaveCount(1);
  expect(await pageCalls(page)).toBe(before);
  // The second press does nothing, and the confirm stays until the first one's call has ended: as it leaves the page,
  // the call has reached the mock (which answers after a moment), not before.
  const pressed = await confirm.getByRole("button", { name: "Close ticket", exact: true }).evaluate(el => new Promise(resolve => {
    const box = el.closest('[role="alertdialog"]')!;
    const calls = () => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.pageCall ?? 0;
    const start = calls();
    let busy: string | null = null;
    const watch = new MutationObserver(() => {
      if (box.isConnected) return;
      watch.disconnect();
      resolve({ busy, callsAsItCloses: calls() - start });
    });
    watch.observe(document.body, { childList: true, subtree: true });
    (el as HTMLElement).click();
    busy = el.getAttribute("aria-busy");
    (el as HTMLElement).click();
  }));
  expect(pressed).toEqual({ busy: null, callsAsItCloses: 1 });
  await expect(confirm).toHaveCount(0);
  await expect(close).toHaveCount(2);
  expect(await pageCalls(page)).toBe(before + 1);
});
