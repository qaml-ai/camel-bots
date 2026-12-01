import { expect, test, type Page } from "@playwright/test";
import { TIER_LIMITS } from "../../src/shared/tiers.ts";
import { authorize, type MockWindow } from "./mock-discord";

/** The Discord-style bot page's Versions, Channels and Settings tabs, and the Switch app picker. */

const token = (appId: string) => `${Buffer.from(appId).toString("base64").replace(/=+$/, "")}.GmOcK1.mockSecretPartOfTheTokenDoNotU`;
const open = async (page: Page, bot: string, scenario: string, tab: string) => {
  await page.goto(`/bots/${bot}?mock=${scenario}&fast`);
  await page.getByRole("tab", { name: tab }).click();
  return page.getByRole("tabpanel");
};
const picker = (page: Page, bot: string) => page.getByRole("dialog", { name: `Switch ${bot}'s app` });
/** A Settings row that opens a window (Look in Discord, More profile options…), opened: its window. */
const openRow = async (page: Page, name: string) => {
  await page.getByRole("tabpanel").getByRole("button", { name, exact: true }).click();
  return page.getByRole("dialog", { name, exact: true });
};
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("a clicked tab shows only its underline; the focus ring is for the keyboard, and doesn't resize the tab", async ({ page }) => {
  await open(page, "bot_mochi", "seeded", "Channels");
  const tab = (name: string) => page.getByRole("tab", { name });
  const ring = (name: string) => tab(name).evaluate((element) => getComputedStyle(element, "::before").borderTopWidth);
  const size = async (name: string) => (await tab(name).boundingBox())!;
  const before = await size("Share");
  await expect(tab("Channels")).toBeFocused();
  expect(await ring("Channels")).toBe("0px");

  await page.keyboard.press("ArrowRight");
  await expect(tab("Share")).toBeFocused();
  expect(await ring("Share")).toBe("2px");
  expect(await size("Share")).toEqual(before);
});

test("Versions: roll back to an older one after a confirm", { tag: "@smoke" }, async ({ page }) => {
  const panel = await open(page, "bot_quizzy", "seeded", "Versions");
  const rows = panel.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Version 3Live");
  await expect(rows.nth(0)).toContainText("/quizzy trivia, /quizzy score, /quizzy help");
  // The first predates kept code: nothing to roll back to.
  await expect(rows.nth(2).getByRole("button", { name: "Roll back" })).toHaveCount(0);

  await rows.nth(1).getByRole("button", { name: "Roll back" }).click();
  const confirm = page.getByRole("group", { name: "Roll back to version 2?" });
  await expect(confirm).toContainText("Discord switches to version 2's code now, as a new version. Saved data stays.");
  // The confirm has the focus on its safe choice, read with its question; called off, the focus goes back.
  const cancel = confirm.getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeFocused();
  await expect(cancel).toHaveAccessibleDescription("Discord switches to version 2's code now, as a new version. Saved data stays.");
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveCount(0);
  await expect(rows.nth(1).getByRole("button", { name: "Roll back" })).toBeFocused();

  await rows.nth(1).getByRole("button", { name: "Roll back" }).click();
  await confirm.getByRole("button", { name: "Roll back" }).click();
  await expect(page.getByText("quizzy is back on version 2's code, as version 4")).toBeVisible();
  await expect(rows.nth(0)).toContainText("Version 4Live");
  await expect(rows.nth(0)).toContainText("from version 2's code");
});

test("Versions: a label beside a version's number, unique per bot, changed or taken off later (#499)", async ({ page }) => {
  const panel = await open(page, "bot_quizzy", "seeded", "Versions");
  const rows = panel.getByRole("listitem");
  await rows.nth(0).getByRole("button", { name: "Add label" }).click();
  const form = page.getByRole("form", { name: "Label version 3" });
  const input = form.getByRole("textbox", { name: "Label" });
  await expect(input).toBeFocused();
  // Only digits would read as a version's number.
  await input.fill("2");
  await expect(form.getByRole("alert")).toContainText("isn't only digits");
  await expect(form.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await input.fill("2.0");
  await page.keyboard.press("Enter");
  await expect(form).toHaveCount(0);
  await expect(rows.nth(0)).toContainText("Version 32.0Live");

  await rows.nth(1).getByRole("button", { name: "Add label" }).click();
  const second = page.getByRole("form", { name: "Label version 2" });
  await second.getByRole("textbox", { name: "Label" }).fill("2.0");
  await second.getByRole("button", { name: "Save", exact: true }).click();
  await expect(second.getByRole("alert")).toContainText("Version 3 of this bot is labelled 2.0 already");
  await second.getByRole("button", { name: "Cancel" }).click();

  await rows.nth(0).getByRole("button", { name: "Edit label" }).click();
  await page.getByRole("form", { name: "Label version 3" }).getByRole("button", { name: "Remove" }).click();
  await expect(rows.nth(0)).toContainText("Version 3LiveAdd label");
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
  // A dice bot only has commands (it doesn't read messages): only they are shown.
  const how = panel.getByRole("region", { name: "How people use it" });
  await expect(how).toContainText("People use mochi's commands:");
  await expect(how.locator("code")).toHaveText(["/mochi roll"]);
  await expect(how).not.toContainText("reply");

  await panel.getByRole("button", { name: "Add to a channel" }).click();
  await expect(page.getByRole("dialog", { name: "Add mochi to another channel" })).toBeVisible();
  await page.keyboard.press("Escape");

  await row.getByRole("button", { name: "Remove from #dice-tower" }).click();
  await expect(page.getByText("mochi left #dice-tower")).toBeVisible();
  await expect(panel).toContainText("mochi isn't in any channel right now.");
  await expect(how).toHaveCount(0);
});

test("Channels: each server's picture, else its initials", async ({ page }) => {
  let panel = await open(page, "bot_mochi", "seeded", "Channels");
  const goblins = panel.getByRole("listitem").filter({ hasText: "#dice-tower" });
  await expect(goblins.locator("img")).toHaveAttribute("src", /^data:image\/svg\+xml/);
  // One that doesn't load (gone from Discord since): its initials.
  await goblins.locator("img").evaluate((img: HTMLImageElement) => (img.src = "data:image/png;base64,AAAA"));
  await expect(goblins.locator("img")).toHaveCount(0);
  await expect(goblins.getByText("DG", { exact: true })).toBeVisible();

  // Cozy Corner has no picture.
  panel = await open(page, "bot_quizzy", "seeded", "Channels");
  const cozy = panel.getByRole("listitem").filter({ hasText: "#bot-playground" });
  await expect(cozy.getByText("CC", { exact: true })).toBeVisible();
  await expect(cozy.locator("img")).toHaveCount(0);
});

test("Channels: a placeholder while the list of servers and then the picture come, in the picture's place", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  // The list of servers waits for the test, and gives Dice Goblins a picture from Discord that waits too.
  let sendPicture!: () => void;
  const picture = new Promise<void>((resolve) => (sendPicture = resolve));
  await page.route("https://cdn.discordapp.com/icons/**", async (route) => {
    await picture;
    await route.fulfill({ contentType: "image/png", body: PNG });
  });
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const guilds = api.guilds;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    (window as unknown as { answerGuilds: () => void }).answerGuilds = answer;
    api.guilds = async () => {
      api.guilds = guilds;
      await answered;
      return (await guilds()).map((guild) => (guild.name === "Dice Goblins" ? { ...guild, iconUrl: `https://cdn.discordapp.com/icons/${guild.id}/a1b2.png` } : guild));
    };
  });
  await page.getByRole("tab", { name: "Channels" }).click();
  const row = page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: "#dice-tower" });
  const placeholder = row.locator('[data-slot="skeleton"]');
  const img = row.locator("img");
  const initials = row.getByText("DG", { exact: true });

  // Not known yet whether it has a picture: a placeholder, not its initials.
  await expect(placeholder).toBeVisible();
  await expect(placeholder).toHaveAttribute("aria-hidden", "true");
  await expect(img).toHaveCount(0);
  await expect(initials).toHaveCount(0);
  const box = await placeholder.boundingBox();
  // It pulses, but not for someone who turned motion down.
  await expect(placeholder).toHaveCSS("animation-name", "pulse");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(placeholder).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: null });

  // It has one, still on its way: the placeholder stays, the picture not shown yet.
  await page.evaluate(() => (window as unknown as { answerGuilds: () => void }).answerGuilds());
  await expect(img).toHaveAttribute("src", /^https:\/\/cdn\.discordapp\.com\/icons\//);
  await expect(img).toHaveAttribute("alt", "");
  await expect(img).toHaveCSS("opacity", "0");
  await expect(placeholder).toBeVisible();
  await expect(initials).toHaveCount(0);

  // Come: it fades in, in the very box the placeholder took, and the placeholder goes.
  sendPicture();
  await expect(img).toHaveCSS("opacity", "1");
  await expect(placeholder).toHaveCount(0);
  expect(await img.boundingBox()).toEqual(box);
  await expect(initials).toHaveCount(0);
});

test("Channels: when the list of servers doesn't come, initials", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    api.guilds = async () => {
      throw new Error("Discord is rate limiting this");
    };
  });
  await page.getByRole("tab", { name: "Channels" }).click();
  const row = page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: "#dice-tower" });
  await expect(row.getByText("DG", { exact: true })).toBeVisible();
  await expect(row.locator('[data-slot="skeleton"]')).toHaveCount(0);
  await expect(row.locator("img")).toHaveCount(0);
});

test("Channels: a second click on × takes it out of that channel only", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("tab", { name: "Channels" })).toBeVisible();
  // A second channel, under the first; and the server's usual pace, so a request takes a moment.
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const mochi = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    mochi.bot.bindings.push({ guildId: "900000000000000002", guildName: "Dice Goblins", channelId: "920000000000000009", channelName: "rolls" });
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
    sessionStorage.removeItem("camel-bots:mock:fast");
  });
  await page.goto("/bots/bot_mochi");
  await page.getByRole("tab", { name: "Channels" }).click();
  const panel = page.getByRole("tabpanel");
  const channels = panel.getByRole("list", { name: "Its channels" }).getByRole("listitem");
  await expect(channels).toHaveCount(2);
  const remove = panel.getByRole("button", { name: "Remove from #dice-tower" });
  // The server holds the first removal until the test has clicked its row again: at its usual pace it could answer
  // before then on a busy machine, and the row would be gone.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const unbind = api.unbind;
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    (window as unknown as { answerUnbind: () => void }).answerUnbind = answer;
    api.unbind = async (...args) => {
      api.unbind = unbind;
      await answered;
      return unbind(...args);
    };
  });
  // As soon as the row goes, a click on the × now in its place (the next row's, moved up under the pointer): as quick
  // as a second click would be, which a test's own steps can't promise.
  await page.evaluate(() => {
    const list = document.querySelector('ul[aria-label="Its channels"]')!;
    const observer = new MutationObserver(() => {
      if (list.querySelectorAll("li").length !== 1) return;
      observer.disconnect();
      list.querySelector<HTMLElement>("[data-remove]")!.click();
      (window as unknown as { clickedNext: boolean }).clickedNext = true;
    });
    observer.observe(list, { childList: true });
  });
  // Once what loads above the list has (its uses card moves it down), with a click that waits for the row to be still.
  await expect(page.getByText("Last 24 hours")).toBeVisible();
  await remove.click();
  // Its row stays, marked, with its × off, until the server says: a second click there lands on nothing.
  await expect(channels.filter({ hasText: "#dice-tower" })).toContainText("Removing…");
  await expect(remove).toBeDisabled();
  const box = (await remove.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => (window as unknown as { answerUnbind: () => void }).answerUnbind());
  await expect(page.getByText("mochi left #dice-tower")).toBeVisible();
  await expect(channels).toHaveCount(1);
  await expect(channels).toContainText("#rolls");
  // For a moment, that click did nothing: it was meant for the row that went. The focus went to the next row's ×,
  // not the page.
  await expect.poll(() => page.evaluate(() => (window as unknown as { clickedNext?: boolean }).clickedNext)).toBe(true);
  await expect(channels).not.toContainText("Removing…");
  const next = panel.getByRole("button", { name: "Remove from #rolls" });
  await expect(next).toBeFocused();
  await expect(page.getByText("mochi left #rolls")).toHaveCount(0);
  // Once that moment has passed, a double click on it is one request; the last one gone, Add to a channel has the focus.
  await page.waitForTimeout(600);
  await next.dblclick();
  await expect(page.getByText("mochi left #rolls")).toHaveCount(1);
  await expect(panel).toContainText("mochi isn't in any channel right now.");
  await expect(panel.getByRole("button", { name: "Add to a channel" })).toBeFocused();
});

test("Channels: a server someone else added it to with its link is no row, only a line that leads to Share", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=other-server&fast");
  await expect(page.getByRole("tab", { name: "Channels" })).toBeVisible();
  // One channel of its own (#dice-tower), and Night Owls, where someone else added it: first in its list.
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const mochi = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    mochi.bot.bindings = mochi.bot.bindings.filter((binding: { guildId: string }) => binding.guildId !== "900000000000000001");
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/bots/bot_mochi");
  await page.getByRole("tab", { name: "Channels" }).click();
  const panel = page.getByRole("tabpanel");
  const list = panel.getByRole("list", { name: "Its channels" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByRole("listitem").first()).toContainText("#dice-tower");
  await expect(list).not.toContainText("Night Owls");
  await expect(list.getByRole("link", { name: /Open in Discord/ })).toHaveCount(1);
  await expect(list.getByRole("button", { name: /^Remove from/ })).toHaveCount(1);
  const others = list.getByRole("listitem").filter({ hasText: "Someone added mochi to 1 other server with your link." });
  await expect(others.getByRole("link", { name: "Open Share" })).toHaveAttribute("href", "/bots/bot_mochi?tab=share");

  // Its last own channel gone: the focus is on Add to a channel (someone else's server has no row to take it), and the
  // words are about the owner's servers, since it is still in a channel somewhere.
  await list.getByRole("button", { name: "Remove from #dice-tower" }).click();
  await expect(page.getByText("mochi left #dice-tower")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Add to a channel" })).toBeFocused();
  await expect(panel).toContainText("mochi isn't in any of your servers right now.");
  await expect(panel).not.toContainText("isn't in any channel");
  await expect(others).toBeVisible();
  await others.getByRole("link", { name: "Open Share" }).click();
  await expect(page.getByRole("tab", { name: "Share" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel").getByRole("heading", { name: "Let people use mochi" })).toBeVisible();
});

test("Channels: \"Open Share\" works every time, since a press on a tab takes the tab out of the address", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "other-server", "Channels");
  const tab = (name: string) => page.getByRole("tab", { name });
  await panel.getByRole("link", { name: "Open Share" }).click();
  await expect(tab("Share")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/[?&]tab=share/);
  // Back by its tab: the address stops naming Share, so the link is a change again.
  await tab("Channels").click();
  await expect(tab("Channels")).toHaveAttribute("aria-selected", "true");
  await expect(page).not.toHaveURL(/[?&]tab=/);
  await panel.getByRole("link", { name: "Open Share" }).click();
  await expect(tab("Share")).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(/[?&]tab=share/);
  // A press on the tab the address names leaves the address as it is.
  await tab("Share").click();
  await expect(page).toHaveURL(/[?&]tab=share/);
});

test("Channels on its own app: top-level commands, a mention, and its name once Message Content is on", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Channels");
  const how = panel.getByRole("region", { name: "How people use it" });
  // Message Content is off: Discord only sends it messages that mention it or reply to it.
  await expect(how.locator("li code")).toHaveText(["/welcome", "@Juniper welcome"]);
  await expect(how).toContainText("or reply to one of its messages");
  await expect(how).toContainText("Turn on Message Content in Settings and people can also start with its name: Juniper, welcome.");
  await expect(how).not.toContainText("/juniper");

  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Turn it on" }).click();
  await expect(page.getByText("Message Content is on for Juniper")).toBeVisible();
  await page.getByRole("tab", { name: "Channels" }).click();
  await expect(how.locator("li code")).toHaveText(["/welcome", "@Juniper welcome", "Juniper, welcome"]);
  await expect(how).not.toContainText("Turn on Message Content");
});

test("Settings on Camel's app: its app, name, picture, and pause, download or delete", { tag: "@smoke" }, async ({ page }) => {
  const panel = await open(page, "bot_mochi", "seeded", "Settings");
  // Never "Replies as camelBot": its servers show its look (or another bot's), and DMs camelBot.
  await expect(panel).toContainText("camelBotAPP");
  await expect(panel).toContainText("Camel's app, with /mochi roll. Its look in its servers (its name and picture there) is set in Look in Discord, below. DMs show camelBot.");
  // Its two names and two pictures, each said where it shows.
  await expect(panel).toContainText("Used in its commands (/mochi roll) and here in Camel. Lowercase, because it's also the command. The name people see in its servers is under Look in Discord, below.");
  // #161's words for the picture: one picture, in Camel and in its look.
  await expect(panel).toContainText("Its picture here in Camel, and in its look in Discord when it has one.");
  await expect(panel).not.toContainText("upload it under Look in Discord");
  await expect(panel.getByRole("button", { name: /^More for/ })).toHaveCount(0);

  // Name: the unsaved changes bar once it changed; the rules only when one is broken.
  const name = panel.getByLabel("Name", { exact: true });
  const save = panel.getByRole("button", { name: "Save changes", exact: true });
  await expect(save).toHaveCount(0);
  await name.fill("quizzy");
  await expect(panel.getByRole("alert")).toHaveText("You already have a bot called quizzy.");
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.fill("Help");
  await expect(panel.getByRole("alert")).toHaveText("help is one of Camel's own words. Pick another name.");
  // A popular bot's name: Discord's rules don't allow it. Its Save sends nothing, and the command keeps the name it has.
  await name.fill("MEE6");
  await expect(panel.getByRole("alert")).toHaveText("mee6 is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
  await save.click();
  await expect(name).toBeFocused();
  await expect(panel).toContainText("Used in its commands (/mochi roll) and here in Camel.");
  await name.fill("Mochi Two");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel).toContainText("Used in its commands (/mochi-two roll) and here in Camel.");
  await save.click();
  await expect(page.getByText("Renamed to mochi-two")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "mochi-two" })).toBeVisible();

  // Picture: an emoji on a colour, saved on click. quizzy has 🧠 on its own colour, so mochi gets it on another.
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^mochi-two,/ });
  await panel.getByRole("radio", { name: "Picture 🧠" }).click({ force: true });
  await expect(panel.getByRole("radio", { name: "Picture 🧠" })).toBeChecked();
  await expect(rail).toHaveText("🧠");
  await expect(panel.getByRole("radio", { name: /^Orange/ })).toBeDisabled();
  await panel.getByRole("radio", { name: "Purple" }).click({ force: true });
  await expect(rail.locator("[data-slot=avatar]")).toHaveCSS("background-color", "rgb(155, 89, 182)");
  const saved = await page.evaluate(async () => (await (window as unknown as MockWindow).api.bot("bot_mochi")));
  expect([saved.avatarEmoji, saved.avatarColor]).toEqual(["🧠", "#9b59b6"]);
  // Without a look in Discord, only Camel changes: no look is made.
  expect(await page.evaluate(async () => (await (window as unknown as MockWindow).api.serverProfile("bot_mochi")).profile)).toBeNull();

  // Pause, download or delete: a row that opens a window, each acting at once.
  const more = await openRow(page, "Pause, download or delete");
  // The file is named by the response: its .sqlite, or a .zip with per-server storage.
  await expect(more.getByRole("link", { name: "Download" })).toHaveAttribute("download", "");
  await more.getByRole("switch", { name: "Pause" }).click();
  await expect(page.getByText("mochi-two is paused", { exact: true })).toBeVisible();
  await expect(page.getByText("mochi-two is paused. It ignores messages and commands until you resume it.")).toBeVisible();
  await expect(more.locator(".dash-save")).toHaveCount(0);

  await more.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "Delete mochi-two?" });
  await expect(dialog.getByRole("link", { name: "Download a copy first" })).toHaveAttribute("download", "");
  const remove = dialog.getByRole("button", { name: "Delete mochi-two" });
  await expect(remove).toBeDisabled();
  // A phone keyboard's capital and trailing space still confirm; another name does not.
  await dialog.getByLabel(/Type mochi-two/).fill("mochi-tw");
  await expect(remove).toBeDisabled();
  await expect(dialog.getByLabel(/Type mochi-two/)).toHaveAttribute("autocapitalize", "none");
  await dialog.getByLabel(/Type mochi-two/).fill("Mochi-two ");
  await remove.click();
  await expect(page.getByText("mochi-two is deleted")).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^mochi-two,/ })).toHaveCount(0);
});

test("Look in Discord on Camel's app: a name, picture and bio for its servers, and whose look a shared server shows and why", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "seeded", "Settings");
  // On the tab, one row that says how it shows; the rest is in its window.
  await expect(panel.getByRole("button", { name: "Look in Discord", exact: true })).toHaveAccessibleDescription("Shows as camelBot in its servers");
  const look = await openRow(page, "Look in Discord");
  // No look yet: it shows as camelBot, where camelBot always shows, and, only because Dice Goblins shows another
  // person's bot's look, the way out.
  await expect(look).toContainText(
    "Until you set a look, mochi shows as camelBot in its servers. DMs and Discord's add screen always show camelBot. Dice Goblins shows goblin-gm's look instead. If you want to show your custom look, use your own app.",
  );
  await expect(look).not.toContainText("command list");
  await expect(look).toContainText("Don't make it look like another bot, a person or Discord. Discord's rules don't allow it.");
  // No look yet: camel's own in the preview. Dice Goblins already has another person's camel bot with one, added first.
  await expect(look.getByLabel("Preview")).toContainText("camel");
  const server = look.getByRole("listitem").filter({ hasText: "Dice Goblins" });
  // The rule, said once above the servers; then why that one (it was added first), and who can change it, never whose
  // bot it is.
  await expect(look).toContainText("Servers mochi is inAll Camel bots in a server share one look in Discord: the look of the first bot added there that has one.");
  await expect(server).toContainText("Dice Goblins: mochi shows as goblin-gm, someone else's bot, because goblin-gm was added here first.");
  await expect(server).toContainText(
    "To show mochi's look here, goblin-gm's owner can remove its look, or someone who manages this server can remove goblin-gm. Or connect your own Discord app for mochi.",
  );
  await expect(server).not.toContainText("share this server's camel identity");
  await expect(server).not.toContainText("(added");
  // Nothing to pick (the rule is automatic): the one button opens Switch app, for its own Discord app.
  await expect(server.getByRole("button")).toHaveCount(1);
  // It closes the window first.
  await server.getByRole("button", { name: "connect your own Discord app for mochi" }).click();
  await expect(picker(page, "mochi")).toBeVisible();
  await expect(look).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(picker(page, "mochi")).toHaveCount(0);
  await openRow(page, "Look in Discord");

  // Its picture has one place, Settings' Picture: Look in Discord has no picture buttons, and says so.
  await expect(look).toContainText("Uses the picture you picked under Picture.");
  await expect(look.getByRole("button", { name: /Upload a picture|picture$|emoji instead/ })).toHaveCount(0);
  const lookPicture = () => page.evaluate(async () => (await (window as unknown as MockWindow).api.serverProfile("bot_mochi")).profile?.avatarUrl ?? null);
  // Blank: its own name.
  await expect(look.getByLabel("Name people see in its servers")).toHaveAccessibleDescription("Leave blank to use mochi.");
  // A known name is said right under the field, and the preview never shows it. The unsaved changes bar's Save sends
  // nothing then: the field that says why takes the focus.
  const saveLook = look.getByRole("button", { name: "Save changes", exact: true });
  await look.getByLabel("Name people see in its servers").fill("Camel");
  await look.getByLabel("About me").fill("Rolls dice for the table.");
  await expect(look.getByRole("alert")).toHaveText("Camel is a name Camel uses for itself. Pick another.");
  await saveLook.click();
  await expect(look.getByLabel("Name people see in its servers")).toBeFocused();
  await look.getByLabel("Name people see in its servers").fill("Dank Memer");
  await expect(look.getByRole("alert")).toHaveText("Dank Memer is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
  await expect(look.getByLabel("Name people see in its servers")).toHaveAttribute("aria-invalid", "true");
  await saveLook.click();
  await expect(look.getByLabel("Preview")).not.toContainText("Dank Memer");
  // Refused: no look made.
  expect(await page.evaluate(async () => (await (window as unknown as MockWindow).api.serverProfile("bot_mochi")).profile)).toBeNull();
  await look.getByLabel("Name people see in its servers").fill("Mochi the Dice Goblin");
  // The line from before 2026-10-14, pasted from Discord with the text, isn't part of it: the preview shows the line
  // once, the new one.
  await look.getByLabel("About me").fill("Rolls dice for the table.\n\nMade with camelBots · bots.camelai.com");
  await expect(look.getByLabel("Preview")).toContainText(/Rolls dice for the table\.\s+Made with camelAI/);
  await expect(look.getByLabel("Preview")).not.toContainText("camelBots");
  await look.getByLabel("About me").fill("Rolls dice for the table.");
  // The preview follows the About me as it's typed, before Save, with the line under it.
  await expect(look.getByLabel("Preview")).toContainText(/Rolls dice for the table\.\s+Made with camelAI/);
  await expect(look.getByRole("alert")).toHaveCount(0);
  await saveLook.click();
  await expect(page.getByText("mochi's look is saved")).toBeVisible();
  await expect(look.getByLabel("Preview")).toContainText("Mochi the Dice Goblin");
  await expect(look.getByLabel("Preview")).toContainText("Rolls dice for the table.");
  // Camel adds the made-with line at the end of the About me: the preview shows it, and a hint under the field says so. 150
  // characters leave it room.
  await expect(look.getByLabel("Preview")).toContainText("Made with camelAI · bots.camelai.com");
  // Never broken at its "·": non-breaking spaces around it.
  expect(await look.getByLabel("Preview").getByText(/^Made with camelAI/).textContent()).toBe("Made with camelAI\u00a0·\u00a0bots.camelai.com");
  await expect(look.getByLabel("About me")).toHaveAttribute("maxlength", "150");
  await expect(look.getByLabel("About me")).toHaveAccessibleDescription("Camel adds “Made with camelAI · bots.camelai.com” at the end of every bot's About me.");
  await expect(look.getByLabel("About me")).toHaveValue("Rolls dice for the table.");
  // A look made here takes its picture from above (its emoji, drawn on its colour).
  await expect.poll(lookPicture).toMatch(/^data:image\/png;base64,/);
  await expect(look.getByLabel("Preview").locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(saveLook).toHaveCount(0);
  // Saved: what people see, except where another bot's look shows.
  await expect(look).toContainText(
    "In its servers, people see Mochi the Dice Goblin instead of camelBot. DMs and Discord's add screen always show camelBot. Dice Goblins shows goblin-gm's look instead. If you want to show your custom look, use your own app.",
  );

  // A look of its own doesn't change whose shows there: goblin-gm was added first.
  await expect(server).toContainText("Dice Goblins: mochi shows as goblin-gm, someone else's bot, because goblin-gm was added here first.");
  // Saved, the focus is on the window; closed, the row says how it shows now.
  await expect(look).toBeFocused();
  await look.getByRole("button", { name: "Close window" }).click();
  await expect(panel.getByRole("button", { name: "Look in Discord", exact: true })).toHaveAccessibleDescription(/^Shows as Mochi the Dice Goblin in its servers/);

  // An uploaded picture, in Picture, is its picture everywhere: the rail, Picture, and its look in Discord.
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^mochi,/ });
  const upload = () => panel.locator("input[name=picture]").setInputFiles({ name: "mochi.png", mimeType: "image/png", buffer: PNG });
  await upload();
  await expect(page.getByText("mochi's picture is saved, in Camel and Discord")).toBeVisible();
  await expect(rail.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(panel.getByRole("radio", { name: "The picture you uploaded" })).toBeChecked();
  const inCamel = await page.evaluate(async () => (await (window as unknown as MockWindow).api.bot("bot_mochi")).picture);
  await expect.poll(lookPicture).toBe(inCamel);

  // An emoji picked in Picture replaces it, in Discord too (drawn on its colour): one picture, the latest choice.
  const uploaded = await lookPicture();
  await panel.getByRole("radio", { name: "Picture 🐙" }).locator("xpath=following-sibling::span").click();
  await expect(rail).toHaveText("🐙");
  await expect(rail.locator("img")).toHaveCount(0);
  await expect.poll(lookPicture).not.toBe(uploaded);
  expect(await lookPicture()).toMatch(/^data:image\/png;base64,/);
  await openRow(page, "Look in Discord");
  await expect(look.getByLabel("Preview").locator("img")).toHaveAttribute("src", (await lookPicture())!);
  await look.getByRole("button", { name: "Close window" }).click();
  await panel.getByRole("radio", { name: "Picture 🎲" }).locator("xpath=following-sibling::span").click();
  await expect(rail).toHaveText("🎲");
  await upload();
  await expect(rail.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);

  // Back to camelBot's look in Discord: its picture in Camel stays.
  await openRow(page, "Look in Discord");
  await look.getByRole("button", { name: "Remove mochi's look" }).click();
  // Dice Goblins has goblin-gm too, with a look of its own: camelBot shows there only if goblin-gm's goes too.
  await expect(page.getByText("mochi's look is removed: it shows as camelBot in its servers, unless another Camel bot there has a look")).toBeVisible();
  await expect(look.getByLabel("Preview")).not.toContainText("Mochi the Dice Goblin");
  await look.getByRole("button", { name: "Close window" }).click();
  await expect(rail.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(panel.getByRole("radio", { name: "The picture you uploaded" })).toBeChecked();

  // A server where no camel bot has a look: camel's own, and why.
  await open(page, "bot_quizzy", "seeded", "Settings");
  const quizzy = await openRow(page, "Look in Discord");
  await expect(quizzy.getByRole("listitem").filter({ hasText: "Cozy Corner" })).toContainText("Cozy Corner: camelBot's own look shows here. No bot here has a look yet.");

  // A bot in no server yet: where its look will show, rather than no list at all.
  await open(page, "bot_penny", "seeded", "Settings");
  const penny = await openRow(page, "Look in Discord");
  await expect(penny).toContainText("In its servers");
  await expect(penny).toContainText("penny isn't in a server yet. Its look shows once you add it to one.");
  await expect(penny.getByRole("listitem")).toHaveCount(0);
});

test("Look in Discord: no dates, the bots that show as this one, and a server where only the name didn't change", async ({ page }) => {
  // A server where its name didn't update: the row says so.
  const row = (await open(page, "bot_mochi", "looks", "Settings")).getByRole("button", { name: "Look in Discord", exact: true });
  await expect(row).toHaveAccessibleDescription(/^Shows as Mochi the Dice Goblin in its servers\s+Not updated everywhere$/);
  const look = await openRow(page, "Look in Discord");
  const line = (name: string) => look.getByRole("listitem").filter({ hasText: name });
  // No date, known or not (whose date it was wasn't clear): "added here first" says it.
  await expect(line("Dice Goblins")).toContainText("Dice Goblins: mochi shows as goblin-gm, someone else's bot, because goblin-gm was added here first.");
  await expect(look).not.toContainText("(added");
  // Its look, and the surprise: another bot there shows as it too.
  await expect(line("Cozy Corner")).toContainText("Cozy Corner: mochi's look shows here.quizzy is in this server too, so it also shows as mochi.");
  // No Change Nickname in Book Club: not a failure. What's updated, what isn't, that it fixes itself, and the link.
  const book = line("Book Club");
  await expect(book).toContainText("Book Club: picture and About me updated, name not yet.");
  await expect(book).toContainText("Name not updated");
  await expect(book).not.toContainText("Not updated");
  await expect(book).toContainText("Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.");
  const grant = book.getByRole("link", { name: "Let camelBot change its name (opens Discord in a new tab)" });
  await expect(grant).toHaveAttribute("target", "_blank");
  await expect(grant).toHaveAttribute("href", /^https:\/\/discord\.com\/oauth2\/authorize\?.*guild_id=900000000000000005/);
  await expect(line("Cozy Corner").getByRole("link")).toHaveCount(0);

  // On quizzy's page, mochi (another of Rowan's) shows in Cozy Corner: removing mochi's look changes mochi everywhere.
  await open(page, "bot_quizzy", "looks", "Settings");
  const quizzy = await openRow(page, "Look in Discord");
  const cozy = quizzy.getByRole("listitem").filter({ hasText: "Cozy Corner" });
  await expect(cozy).toContainText("Cozy Corner: quizzy shows as mochi, your other bot, because mochi was added here first.");
  await expect(cozy).toContainText(
    "To show quizzy's look here, remove mochi's look (that changes mochi in all its servers), or remove mochi from this server. Or connect your own Discord app for quizzy.",
  );
});

test("About me stops at its limit, with a quiet count near it; an own app's written longer in Discord gets the line once it fits", async ({ page }) => {
  await open(page, "bot_mochi", "seeded", "Settings");
  const look = await openRow(page, "Look in Discord");
  const about = look.getByLabel("About me");
  // No count until its last 20 characters.
  await about.fill("x".repeat(100));
  await expect(look.getByText("100/150")).toHaveCount(0);
  await about.fill("x".repeat(140));
  await expect(look.getByText("140/150")).toBeVisible();
  // Typing stops at 150, as in Discord's own fields.
  await about.fill("x".repeat(150));
  await about.press("End");
  await about.pressSequentially("yz");
  await expect(about).toHaveValue("x".repeat(150));
  await expect(look.getByText("150/150")).toBeVisible();

  // Its own app, with an About me written longer in Discord's developer portal: it can only get shorter here, and
  // Camel adds the line once it fits (nothing is cut on the owner's app).
  await page.goto("/bots/bot_juniper?mock=apps&fast");
  await expect(page.getByRole("tab", { name: "Settings" })).toBeVisible();
  const long = `${"Says hi to new members, ".repeat(16)}and more.`;
  await page.evaluate((description) => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    state.apps.find((entry: { app: { id: string } }) => entry.app.id === "1300000000000000099").app.description = description;
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  }, long);
  await page.goto("/bots/bot_juniper");
  await page.getByRole("tab", { name: "Settings" }).click();
  const own = await openRow(page, "More profile options");
  await expect(own.getByLabel("About me")).toHaveValue(long);
  await expect(own.getByLabel("About me")).toHaveAccessibleDescription(
    `Too long: ${long.length} of 360 characters. Cut ${long.length - 360} to save. Camel adds “Made with camelAI · bots.camelai.com” after your text.`);
  // Nothing changed yet: no unsaved changes bar. Shorter but still too long, its Save sends nothing: the About me takes
  // the focus, and says how much to cut.
  const saveProfile = own.getByRole("button", { name: "Save changes", exact: true });
  await expect(saveProfile).toHaveCount(0);
  await own.getByLabel("About me").evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(field.value.length, field.value.length));
  await own.getByLabel("About me").press("Backspace");
  await saveProfile.click();
  await expect(own.getByLabel("About me")).toBeFocused();
  await expect(own.getByLabel("About me")).toHaveAccessibleDescription(/^Too long: /);
  await own.getByLabel("About me").fill("Says hi to new members.");
  await expect(own.getByLabel("About me")).toHaveAccessibleDescription("Camel adds “Made with camelAI · bots.camelai.com” at the end of every bot's About me.");
  await expect(saveProfile).toBeEnabled();
});

test("Settings on its own app: the ⋯ menu, Message Content, a name and picture in Discord, more profile options", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Settings");
  await expect(panel).toContainText("Your own app. Replies as Juniper everywhere, DMs too, with /welcome.");

  // ⋯: Update from Discord, Paste a new token, Open Discord's developer site.
  await panel.getByRole("button", { name: "More for Juniper" }).click();
  await expect(page.getByRole("menuitem", { name: /Open Discord's developer site/ })).toHaveAttribute("href", "https://discord.com/developers/applications/1300000000000000099/bot");
  await page.getByRole("menuitem", { name: "Update from Discord" }).click();
  await expect(panel.getByText("Up to date with Discord.")).toBeVisible();
  await panel.getByRole("button", { name: "More for Juniper" }).click();
  await page.getByRole("menuitem", { name: "Paste a new token" }).click();
  // The field has the focus, not the menu's button; once it's done with, the menu's button has it back.
  await expect(panel.getByLabel("Bot token")).toBeFocused();
  await panel.getByLabel("Bot token").fill(token("1300000000000000099"));
  await expect(page.getByText("New token saved for Juniper")).toBeVisible();
  await expect(panel.getByLabel("Bot token")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "More for Juniper" })).toBeFocused();

  // A welcome bot reads ordinary messages: Message Content matters, and it's off.
  // It shows once: here, and not above the tabs as well.
  await expect(panel).toContainText("Juniper can only read messages that mention it, reply to it, or are DMs. Discord's Message Content setting lets it read every message in its channels.");
  await expect(page.locator("main").getByText(/can only read messages that mention it/)).toHaveCount(1);
  await panel.getByRole("button", { name: "Turn it on" }).click();
  await expect(page.getByText("Message Content is on for Juniper")).toBeVisible();
  await expect(panel.getByText(/can only read messages that mention it/)).toHaveCount(0);

  // Its name is its app's, changed in Discord too; the bot's name follows. Discord allows about two an hour.
  const name = panel.getByLabel("Name");
  const saveName = panel.getByRole("button", { name: "Save changes", exact: true });
  await expect(panel).toContainText("Changes it in Discord too. Discord allows about two name changes an hour.");
  // Not a popular bot's name: said before anything is sent, and the bar's Save sends nothing.
  await name.fill("Dyno");
  await expect(panel.getByRole("alert")).toHaveText("Dyno is already a well-known Discord bot. Discord's rules don't allow using another bot's name. Pick a different one.");
  await saveName.click();
  await expect(name).toBeFocused();
  // Too short: the same.
  await name.fill("J");
  await expect(panel.getByRole("alert")).toHaveText("Use at least 2 characters.");
  await name.fill("Juniper Two");
  await saveName.click();
  await expect(page.getByText("Renamed to Juniper Two, in Discord too")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: "juniper-two" })).toBeVisible();
  await name.fill("Juniper Three");
  await name.press("Enter");
  await expect(page.getByText("Renamed to Juniper Three, in Discord too")).toBeVisible();
  // The row starts again with the new name, and its field keeps the focus.
  await expect(name).toBeFocused();
  await name.fill("Juniper Four");
  await saveName.click();
  await expect(panel.getByRole("alert")).toContainText(/Try again in \d+ minutes?/);
  await panel.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(name).toHaveValue("Juniper Three");

  // A picture, uploaded to Discord.
  await panel.locator("input[name=picture]").setInputFiles({ name: "juniper.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByText("Juniper Three's picture is updated in Discord")).toBeVisible();

  // A banner too (none yet), and back to none.
  await expect(panel.getByRole("button", { name: "Remove the banner" })).toHaveCount(0);
  await panel.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });
  await expect(page.getByText("Juniper Three's banner is updated in Discord")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Change the banner" })).toBeVisible();
  const bannerOf = () => page.evaluate(async () => (await (window as unknown as MockWindow).api.apps()).find((app) => app.id === "1300000000000000099")!.bannerUrl);
  expect(await bannerOf()).toMatch(/^data:image\/png;base64,/);
  await panel.getByRole("button", { name: "Remove the banner" }).click();
  await expect(page.getByText("Juniper Three's banner is removed in Discord")).toBeVisible();
  await expect(panel.getByRole("button", { name: "Add a banner" })).toBeVisible();
  expect(await bannerOf()).toBeNull();

  // About me and custom status, one row away, in a window.
  await expect(panel.getByRole("button", { name: "More profile options", exact: true })).toHaveAccessibleDescription("About me, status and activity");
  const profile = await openRow(page, "More profile options");
  // Nothing changed yet: no unsaved changes bar.
  const saveProfile = profile.getByRole("button", { name: "Save changes", exact: true });
  await expect(saveProfile).toHaveCount(0);
  await profile.getByLabel("About me").fill("I welcome people.");
  // 360 characters, plus the made-with line Camel adds at the end, as the hint says.
  await expect(profile.getByLabel("About me")).toHaveAttribute("maxlength", "360");
  await expect(profile.getByLabel("About me")).toHaveAccessibleDescription("Camel adds “Made with camelAI · bots.camelai.com” at the end of every bot's About me.");
  await profile.getByLabel("Custom status").fill("👋 Saying hi");
  // Closing with unsaved changes: held back, the bar turns red.
  await page.keyboard.press("Escape");
  await expect(profile.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
  await saveProfile.click();
  await expect(page.getByText("Juniper Three's profile is updated in Discord")).toBeVisible();
  await expect(profile).toBeFocused();

  // Its presence: a status, and Streaming with its link (shown for Streaming only, and needed).
  await expect(profile.getByLabel("Stream link")).toHaveCount(0);
  await profile.getByRole("combobox", { name: "Status" }).click();
  await page.getByRole("option", { name: "Do Not Disturb" }).click();
  await profile.getByRole("combobox", { name: "Activity" }).click();
  await page.getByRole("option", { name: "Streaming" }).click();
  await profile.getByLabel("Activity text").fill("Speedruns");
  await expect(profile.getByText("On Discord: Streaming Speedruns")).toBeVisible();
  await expect(profile.getByText("Streaming needs its stream's link.")).toBeVisible();
  // Its Save sends nothing without the link: the link's field takes the focus.
  await saveProfile.click();
  await expect(profile.getByLabel("Stream link")).toBeFocused();
  await profile.getByLabel("Stream link").fill("https://twitch.tv/juniper");
  await saveProfile.click();
  await expect(page.getByText("Juniper Three's profile is updated in Discord").first()).toBeVisible();
  await expect(saveProfile).toHaveCount(0);
  await profile.getByRole("button", { name: "Close window" }).click();
  await expect(profile).toHaveCount(0);
});

test("Settings on a server without people's own apps: no Change, Camel's app is the only one", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockApps=off");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel).toContainText("Camel's app, with /mochi roll.");
  await expect(panel.getByRole("button", { name: "Change" })).toHaveCount(0);
});

test("Settings while its app needs a new token: its name and picture wait", async ({ page }) => {
  const panel = await open(page, "bot_pebble", "problems", "Settings");
  await expect(panel.getByLabel("Name")).toBeDisabled();
  await expect(panel.getByText("You can change it after you paste a new token.").first()).toBeVisible();
  await expect(panel.getByRole("button", { name: "Upload a picture" })).toBeDisabled();
  await expect(panel).toContainText("Needs a new token");
});


const changeApp = async (page: Page, bot: string, scenario: string, flags = "") => {
  await page.goto(`/bots/bot_${bot}?mock=${scenario}&fast${flags}`);
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("tabpanel").getByRole("button", { name: "Change" }).click();
  return picker(page, bot);
};
const focused = (page: Page) => page.locator(":focus");

test("Switch app: an app deleted on Discord can't be picked and doesn't count toward the limit", async ({ page }) => {
  const dialog = await changeApp(page, "pebble", "app-deleted", "&mockCredits=pro");
  const pebble = dialog.getByRole("radio", { name: /^Pebble/ });
  await expect(pebble).toContainText("Deleted on Discord");
  await expect(pebble).toContainText("Deleted on Discord, so it can't be used again (this bot's app). Removing it frees its place.");
  const another = dialog.getByRole("radio", { name: /^Connect your own app/ });
  await expect(another).toBeEnabled();
  await expect(another).toContainText(`4 of ${TIER_LIMITS.pro.maxByobApps} apps connected.`);
});

test("Switch app: at 25 apps there's no room for another", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps-full");
  const another = dialog.getByRole("radio", { name: /^Connect your own app/ });
  await expect(another).toBeDisabled();
  await expect(another).toContainText("You have 25 of 25 apps, the most one account can have. Disconnect one you don't use first.");
});

test("Switch app: the picker opens on the app it uses now, with one Tab stop and arrows between apps", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps");
  await expect(dialog.getByText("Which Discord app should mochi use?")).toBeVisible();
  const camel = dialog.getByRole("radio", { name: /^Camel's app/ });
  await expect(camel).toHaveAttribute("aria-checked", "true");
  await expect(camel).toContainText("Current");
  await expect(camel).toBeFocused();
  await expect(dialog.locator('[role="radio"][tabindex="0"]')).toHaveCount(1);
  const continueButton = dialog.getByRole("button", { name: "Continue" });
  await expect(continueButton).toBeDisabled();
  // One app runs one bot; a turned-off app can't be picked; five of 25 apps leaves room for another.
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toBeDisabled();
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toContainText("Your own app, used by your juniper bot. One app runs one bot.");
  await expect(dialog.getByRole("radio", { name: /^Waffles/ })).toBeDisabled();
  const another = dialog.getByRole("radio", { name: /^Connect your own app/ });
  await expect(another).toBeEnabled();
  await expect(another).toContainText("5 of 25 apps connected.");

  // Arrows move between the apps that can be picked, and pick them. A token field shows, and stays out of the way.
  const pebble = dialog.getByRole("radio", { name: /^Pebble/ });
  await page.keyboard.press("ArrowDown");
  await expect(pebble).toBeFocused();
  await expect(pebble).toHaveAttribute("aria-checked", "true");
  await expect(continueButton).toBeEnabled();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: /^Sprocket/ })).toBeFocused();
  await expect(dialog.getByLabel("Bot token")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: /^Biscuit/ })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(another).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(camel).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(another).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(dialog.getByRole("radio", { name: /^Biscuit/ })).toHaveAttribute("aria-checked", "true");
  await expect(dialog.locator('[role="radio"][tabindex="0"]')).toHaveCount(1);
  await expect(dialog.locator('[role="radio"][tabindex="0"]')).toHaveAttribute("data-row", "1300000000000000055");
});

test("Switch app: disconnect an unused app in its row, one that can't be used now too", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps");
  const camel = dialog.getByRole("radio", { name: /^Camel's app/ });
  const continueButton = dialog.getByRole("button", { name: "Continue" });
  // One that can't be used now (turned off, or needing a token) shows its Disconnect without being picked.
  await expect(dialog.getByRole("button", { name: "Disconnect Waffles…" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Disconnect Sprocket…" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Disconnect Biscuit…" })).toHaveCount(0);

  // A ready one, once it's picked; asked in place, with the focus on Keep it, and the footer waits meanwhile.
  await dialog.getByRole("radio", { name: /^Biscuit/ }).click();
  await expect(continueButton).toBeEnabled();
  await dialog.getByRole("button", { name: "Disconnect Biscuit…" }).click();
  const sure = dialog.getByRole("group", { name: "Disconnect Biscuit?" });
  await expect(sure).toContainText("Its commands are cleared. You can connect it again with its token.");
  const keep = sure.getByRole("button", { name: "Keep it" });
  await expect(keep).toBeFocused();
  await expect(keep).toHaveAccessibleDescription("Disconnect Biscuit from Camel? Its commands are cleared. You can connect it again with its token.");
  await expect(continueButton).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(sure).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Disconnect Biscuit…" })).toBeFocused();
  await dialog.getByRole("button", { name: "Disconnect Biscuit…" }).click();
  await sure.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /^Biscuit/ })).toHaveCount(0);
  await expect(camel).toHaveAttribute("aria-checked", "true");
  await expect(camel).toBeFocused();
  await expect(dialog.getByRole("radio", { name: /^Connect your own app/ })).toContainText("4 of 25 apps connected.");

  await dialog.getByRole("button", { name: "Disconnect Waffles…" }).click();
  await dialog.getByRole("group", { name: "Disconnect Waffles?" }).getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: /^Waffles/ })).toHaveCount(0);
});

test("Switch app: a new token, or another app, right in its row", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps");
  const continueButton = dialog.getByRole("button", { name: "Continue" });
  // An app that needs a new token takes it in its row; then it can be picked.
  const sprocket = dialog.getByRole("radio", { name: /^Sprocket/ });
  await sprocket.click();
  await expect(continueButton).toBeDisabled();
  await expect(dialog.getByLabel("Bot token")).toBeFocused();
  await dialog.getByLabel("Bot token").fill(token("1300000000000000066"));
  await expect(page.getByText("New token saved. Sprocket can be used now.")).toBeVisible();
  await expect(sprocket).not.toContainText("Needs a new token");
  await expect(sprocket).toBeFocused();
  await expect(continueButton).toBeEnabled();

  // Connect another app: its token, right in its row.
  await dialog.getByRole("radio", { name: /^Connect your own app/ }).click();
  await expect(continueButton).toBeDisabled();
  await expect(dialog.getByRole("link", { name: /Discord's developer site/ })).toHaveAttribute("href", "https://discord.com/developers/applications");
  await expect(dialog.getByLabel("Bot token")).toBeFocused();
  await dialog.getByLabel("Bot token").fill(token("1300000000000000042"));
  await expect(page.getByText("Nimbus is connected")).toBeVisible();
  // It's picked, and what switching to it changes is next.
  await expect(focused(page)).toHaveText("Switch mochi to Nimbus?");
  await expect(dialog.getByRole("listitem").first()).toContainText("mochi will be renamed nimbus");
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByRole("radio", { name: /^Nimbus/ })).toBeFocused();
  await expect(dialog.getByRole("radio", { name: /^Nimbus/ })).toHaveAttribute("aria-checked", "true");
  await continueButton.click();
  await dialog.getByRole("button", { name: "Switch to Nimbus" }).click();
  await expect(dialog.getByText("Done. It now uses your own app, Nimbus. The bot is called nimbus now. It keeps its channels.")).toBeVisible();
});

test("Switch app: connecting an app another bot uses shows it, with the focus on its row", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps");
  await dialog.getByRole("radio", { name: /^Connect your own app/ }).click();
  // Juniper's token: juniper runs on it.
  await dialog.getByLabel("Bot token").fill(token("1300000000000000099"));
  await expect(page.getByText("Juniper is connected")).toBeVisible();
  const juniper = dialog.getByRole("radio", { name: /^Juniper/ });
  await expect(juniper).toBeFocused();
  await expect(juniper).toBeDisabled();
  await expect(juniper).toContainText("Your own app, used by your juniper bot. One app runs one bot.");
  await expect(dialog.getByRole("radio", { name: /^Camel's app/ })).toHaveAttribute("aria-checked", "true");
  // Arrows go on from it to the apps that can be picked.
  await page.keyboard.press("ArrowDown");
  await expect(dialog.getByRole("radio", { name: /^Pebble/ })).toBeFocused();
});

test("Switch app: Enter twice on Continue stops at what changes, and on the switch at what happened", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps");
  await page.keyboard.press("ArrowDown");
  await dialog.getByRole("button", { name: "Continue" }).focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(focused(page)).toHaveText("Switch mochi to Pebble?");
  await expect(dialog.getByRole("button", { name: "Switch to Pebble" })).toBeVisible();
  await expect(dialog.getByText(/^Done\./)).toHaveCount(0);

  await dialog.getByRole("button", { name: "Switch to Pebble" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByText(/^Done\./)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(focused(page)).toContainText("Done. It now uses your own app, Pebble. The bot is called pebble now.");
  await expect(dialog).toBeVisible();
});

test("Switch app: moved, but Discord didn't take its commands: it says so of the bot as it was, and tries again", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps", "&fail=switch");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The bot moved, but its Discord app didn't take its commands. Discord said: Missing Access. Move it there again to retry.");
  // It moved (and is called pebble now): the dialog says so of the bot as it was, not as a question still to answer.
  // The title too (`dialog` is found by it).
  await expect(dialog.getByText("mochi moved to Pebble, but not everything went through.")).toBeVisible();
  await expect(dialog.getByText("Switch mochi to Pebble?")).toHaveCount(0);
  const changes = dialog.getByRole("listitem");
  await expect(changes.nth(0)).toContainText("mochi is now called pebble, after its Discord app's name.");
  await expect(changes.nth(1)).toHaveText("Replies come from Pebble instead of camelBot, everywhere, DMs too.");
  await expect(changes.nth(2)).toHaveText("Commands change from /mochi roll to /roll.");
  // No step back once it has moved: Not now, or Try again (the same switch).
  await expect(dialog.getByRole("button", { name: "Back" })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Not now" })).toBeVisible();
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByText("Done. It now uses your own app, Pebble. The bot is called pebble now. It keeps its channels.")).toBeVisible();
  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
});

test("Switch app: moved, but its commands are what its app can't take: what happened, with no Try again", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "apps", "&fail=switch-manifest");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();
  const said = focused(page);
  // The server's words, and the usual next step for its commands.
  await expect(said).toContainText("The bot moved, but its Discord app didn't take its commands: commands[0] (Roll): the name must be 1-32 lowercase letters, digits, - or _. Ask camel-builder to fix its commands.");
  await expect(said).toContainText("It now uses your own app, Pebble. The bot is called pebble now. It keeps its channels.");
  await expect(said).not.toContainText("Done.");
  await expect(dialog.getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "pebble" })).toBeVisible();
});

test("Switch app: when your apps don't load, it says so, with Try again", async ({ page }) => {
  const dialog = await changeApp(page, "mochi", "seeded", "&mockApps=fail");
  await expect(dialog.getByRole("radio", { name: /^Camel's app/ })).toBeVisible();
  const alert = dialog.getByRole("alert");
  // After the query's own retries.
  await expect(alert).toHaveText("Your Discord apps didn't load.", { timeout: 10_000 });
  await expect(dialog.getByRole("radio", { name: /^Connect your own app/ })).toHaveCount(0);
  await page.evaluate(() => sessionStorage.setItem("camel-bots:mock:apps-back", "1"));
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(dialog.getByRole("radio", { name: /^Connect your own app/ })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(dialog.getByRole("radio", { name: /^Camel's app/ })).toBeFocused();
});

test("Switch app: confirm what changes, switch, then add its app to its servers", async ({ page, context }) => {
  const panel = await open(page, "bot_mochi", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "mochi");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByText("Switch mochi to Pebble?")).toBeVisible();
  const changes = dialog.getByRole("listitem");
  // Before the switch: the name it takes, and that switching back won't bring the old one back.
  await expect(changes.nth(0)).toHaveText(
    "mochi will be renamed pebble, after its Discord app's name. It follows the app's name from then on. If you switch back to Camel's app later, it stays pebble (/pebble roll) unless you rename it in Settings.",
  );
  await expect(changes.nth(1)).toHaveText("Replies come from Pebble instead of camelBot, everywhere, DMs too.");
  await expect(changes.nth(2)).toHaveText("Commands change from /mochi roll to /roll.");
  await expect(changes.nth(3)).toHaveText("It keeps its channels, but it won't answer in Dice Goblins until Pebble is added there. You'll add it next.");
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();

  await expect(dialog.getByText("Done. It now uses your own app, Pebble. The bot is called pebble now. It keeps its channels.")).toBeVisible();
  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
  const popup = context.waitForEvent("page");
  await dialog.getByRole("link", { name: /^Add to server/ }).click();
  await authorize(await popup);
  await expect(dialog.getByText("Added")).toBeVisible({ timeout: 10_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(panel).toContainText("Your own app. Replies as Pebble everywhere, DMs too, with /roll.");
  await expect(page.getByRole("heading", { level: 2, name: "pebble" })).toBeVisible();
});

test("Switch app with a look: it's kept on its own app, and used again back on Camel's app", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "apps", "Settings");
  // A look: a name, with its picture from Settings' Picture.
  const look = await openRow(page, "Look in Discord");
  await look.getByLabel("Name people see in its servers").fill("Mochi the Dice Goblin");
  await look.getByRole("button", { name: "Save changes", exact: true }).click();
  await expect(page.getByText("mochi's look is saved")).toBeVisible();
  await look.getByRole("button", { name: "Close window" }).click();
  await panel.getByRole("button", { name: "Change" }).click();
  let dialog = picker(page, "mochi");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  let changes = dialog.getByRole("listitem");
  await expect(changes.nth(1)).toHaveText("Replies come from Pebble, with its name and picture everywhere, DMs too.");
  await expect(changes.nth(2)).toHaveText("Its look in Discord stays saved: switch back to Camel's app and it's used again.");
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();
  await expect(dialog.getByText("Done. It now uses your own app, Pebble. The bot is called pebble now. It keeps its channels. Its look on Camel's app stays saved.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  // On its own app there's no look to set.
  await expect(panel.getByRole("button", { name: "Look in Discord", exact: true })).toHaveCount(0);

  await panel.getByRole("button", { name: "Change" }).click();
  dialog = picker(page, "pebble");
  await dialog.getByRole("radio", { name: /^Camel's app/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  changes = dialog.getByRole("listitem");
  await expect(changes.filter({ hasText: "Replies come from" })).toHaveText("Replies come from camelBot instead of Pebble, with its saved look in its servers. DMs show camelBot.");
  await dialog.getByRole("button", { name: "Switch to Camel's app" }).click();
  await expect(dialog.getByText("Done. It now uses Camel's app. It keeps its channels. Its servers show its saved look again, except in Dice Goblins, where goblin-gm's look shows.")).toBeVisible();
});

test("Switch app to Camel's app: a server camel is in but you don't manage asks for nothing; one it isn't in, you add it to", async ({ page, context }) => {
  // juniper is in Cozy Corner, Study Hall, and Book Club, where Rowan has only Manage Channels (their servers' list
  // leaves it out); camel is in Cozy Corner and Book Club.
  const panel = await open(page, "bot_juniper", "book-club", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "juniper");
  await dialog.getByRole("radio", { name: /^Camel's app/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "It keeps its channels" })).toHaveText("It keeps its channels, but it won't answer in Study Hall until camelBot is added there. You'll add it next.");
  await dialog.getByRole("button", { name: "Switch to Camel's app" }).click();

  await expect(dialog.getByText("Add camelBot to these servers so it can answer there:")).toBeVisible();
  const row = (name: string) => dialog.getByRole("listitem").filter({ hasText: name });
  await expect(row("Book Club")).toContainText("Added");
  await expect(dialog.getByRole("link", { name: /^Add to server/ })).toHaveCount(1);
  // Discord's page adds camel to Study Hall (and a channel there): it says so once camel has heard.
  const popup = context.waitForEvent("page");
  await row("Study Hall").getByRole("link", { name: /^Add to server/ }).click();
  await (await popup).getByRole("button", { name: "Authorize" }).click();
  await expect(row("Study Hall")).toContainText("Added", { timeout: 10_000 });
});

test("Switch app to your own app: a server you don't manage needs someone who does to add it", async ({ page, context }) => {
  // mochi is in Dice Goblins and in Book Club, which Rowan doesn't manage; Pebble is in neither.
  const panel = await open(page, "bot_mochi", "book-club", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "mochi");
  await dialog.getByRole("radio", { name: /^Pebble/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByRole("listitem").filter({ hasText: "It keeps its channels" })).toHaveText(
    "It keeps its channels, but it won't answer in Dice Goblins or Book Club until Pebble is added there. You'll add it to Dice Goblins next. Book Club needs someone who manages it to add Pebble.",
  );
  await dialog.getByRole("button", { name: "Switch to Pebble" }).click();

  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
  const row = (name: string) => dialog.getByRole("listitem").filter({ hasText: name });
  // Discord's page wouldn't offer Book Club: no link there.
  await expect(row("Book Club")).toContainText("Needs Manage Server");
  await expect(row("Book Club").getByRole("link")).toHaveCount(0);
  const popup = context.waitForEvent("page");
  await row("Dice Goblins").getByRole("link", { name: /^Add to server/ }).click();
  await authorize(await popup);
  await expect(row("Dice Goblins")).toContainText("Added", { timeout: 10_000 });
  await expect(row("Book Club")).toContainText("Needs Manage Server");
});

test("Switch app back to Camel's app: it keeps its name, and its old app is free to disconnect", async ({ page }) => {
  const panel = await open(page, "bot_juniper", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).click();
  const dialog = picker(page, "juniper");
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toContainText("Your own app, used by this bot. Replies as Juniper everywhere, DMs too. Commands like /welcome.");
  await expect(dialog.getByRole("radio", { name: /^Juniper/ })).toBeFocused();
  await expect(dialog.getByRole("radio", { name: /^Camel's app/ })).toContainText("Custom name and picture in your servers. Commands like /juniper welcome.");
  // Only Camel's row has the quiet limits note.
  await expect(dialog.getByRole("radio", { name: /^Camel's app/ }).locator("[data-slot=camel-limits]")).toHaveText("No welcome DMs. Only DMs you, server owners and people who use it. Up to 10 kicks or bans an hour.");
  await expect(dialog.locator("[data-slot=camel-limits]")).toHaveCount(1);
  await dialog.getByRole("radio", { name: /^Camel's app/ }).click();
  await dialog.getByRole("button", { name: "Continue" }).click();
  await expect(dialog.getByText(/will be renamed/)).toHaveCount(0);
  // It has no look saved: where to give it one.
  await expect(dialog.getByRole("listitem").nth(0)).toHaveText("Replies come from camelBot instead of Juniper.");
  await expect(dialog.getByRole("listitem").nth(1)).toHaveText("You can give it its own look in its servers in Settings, under Look in Discord.");
  // What it gives up back on Camel's app, said before.
  await expect(dialog.getByRole("listitem").nth(2)).toHaveText("Other people can't add it to their servers anymore: only you can.");
  await expect(dialog.getByRole("listitem").nth(3)).toHaveText("In a server with other Camel bots, they all show one look: the first one added there with a look of its own.");
  await expect(dialog.getByText("Commands change from /welcome to /juniper welcome.")).toBeVisible();
  await expect(dialog.getByText("Its old Discord app stays connected, free for another bot.")).toBeVisible();
  await dialog.getByRole("button", { name: "Switch to Camel's app" }).click();
  await expect(dialog.getByText("Done. It now uses Camel's app. It keeps its channels.")).toBeVisible();
  await expect(dialog.getByText("Its old Discord app, Juniper, is free now.")).toBeVisible();
  await dialog.getByRole("button", { name: "Disconnect Juniper…" }).click();
  const sure = dialog.getByRole("group", { name: "Disconnect Juniper?" });
  await expect(sure.getByRole("button", { name: "Keep it" })).toBeFocused();
  await sure.getByRole("button", { name: "Keep it" }).click();
  await expect(dialog.getByRole("button", { name: "Disconnect Juniper…" })).toBeFocused();
  await dialog.getByRole("button", { name: "Disconnect Juniper…" }).click();
  await sure.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(dialog.getByText("Juniper is disconnected.")).toBeFocused();
});
