import { expect, test, type Page } from "@playwright/test";

/**
 * The Discord Activity's shell (src/activity, activity.html) in mock mode: Discord's SDK and the Activity's routes
 * answer in the page (src/activity/mock-discord.ts, src/api/mock/activity.ts says what `?mockActivity=` and the rest
 * mean). The flow (handshake, sign-in, session, authenticate), the pages as a member and a manager, the page that
 * opens first, the picker, a DM, no bots (and what each person can do instead), the error, the person's language,
 * links, renewing the session, and a live page's refresh.
 */

const open = (page: Page, query = "") => page.goto(`/activity.html?mock=seeded&fast${query ? `&${query}` : ""}`);
const pages = (page: Page) => page.getByRole("navigation", { name: "Pages" });
type Calls = { sessions: number; authorizations: number; authentications: number; links: string[] };
const calls = (page: Page) => page.evaluate(() => (window as unknown as { mockActivity: Calls }).mockActivity);

test("A member: Discord's sign-in and a session, then the bot's pages for everyone, with no server menu and no owner's tools", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  const nav = pages(page);
  await expect(nav.getByRole("button", { name: "Leaderboard" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("button")).toHaveCount(1);
  await expect(nav.getByRole("heading")).toHaveCount(0);
  // One server: no menu and no server line. No Edit, no Sign out, no way to another page of ours.
  await expect(page.getByRole("group", { name: "Server" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expect(nav.getByRole("link")).toHaveCount(0);
  await expect(page.getByText("Rowan", { exact: true })).toBeVisible();
  await expect(page.getByText("Member", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Manage" })).toHaveCount(0);
  await expect(page.getByLabel("Greeting")).toHaveCount(0);
  expect(await calls(page)).toMatchObject({ authorizations: 1, sessions: 1, authentications: 1 });
  // The address is the shell's own: pages are kept in React, never in it.
  await nav.getByRole("button", { name: "Leaderboard" }).click();
  expect(new URL(page.url()).pathname).toBe("/activity.html");
});

test("A manager: the admins' pages under their heading, and in place of Settings a card that opens them on the web", async ({ page }) => {
  await open(page, "mockActivity=manager");
  const nav = pages(page);
  await expect(nav.getByRole("button")).toHaveText(["Leaderboard", "Tickets"]);
  await expect(nav.getByRole("heading", { name: "For admins" })).toBeVisible();
  await expect(page.getByText("Admin", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Manage" }).click();
  const card = page.getByRole("region", { name: "Settings" });
  await expect(card.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(card.getByText("Change this bot's settings on the web.")).toBeVisible();
  // No settings form in an Activity (v1).
  await expect(page.getByLabel("Greeting")).toHaveCount(0);
  await card.getByRole("button", { name: "Open settings" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/settings/servers"]);
  await nav.getByRole("button", { name: "Tickets" }).click();
  await expect(nav.getByRole("button", { name: "Tickets" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("button", { name: "Leaderboard" })).not.toHaveAttribute("aria-current", "page");
});

test("The Settings card: its owner goes to the bot's own dashboard in this server; a member has none", async ({ page }) => {
  await open(page, "mockActivity=owner");
  await expect(page.getByText("Owner", { exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Manage" }).click();
  await page.getByRole("button", { name: "Open settings" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/bots/bot_mochi/dashboard?server=900000000000000002"]);
  await open(page, "mockActivity=member");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open settings" })).toHaveCount(0);
});

test("The page that opens first: a button's page, else the one the bot marked, else the first it has for them", async ({ page }) => {
  const current = () => pages(page).locator('[aria-current="page"]');
  await open(page, "mockActivity=manager&mockActivityMark=tickets");
  await expect(current()).toHaveText("Tickets");
  await open(page, "mockActivity=manager&mockActivityMark=tickets&mockActivityPage=index");
  await expect(current()).toHaveText("Leaderboard");
  await open(page, "mockActivity=manager&mockActivityPage=tickets");
  await expect(current()).toHaveText("Tickets");
  // A button's page this member may not open, and one that isn't there: the first page.
  await open(page, "mockActivity=member&mockActivityPage=tickets");
  await expect(current()).toHaveText("Leaderboard");
  await open(page, "mockActivity=manager&mockActivityPage=gone");
  await expect(current()).toHaveText("Leaderboard");
});

test("No bot yet: Pick a bot lists the server's bots by picture and name, and the one picked opens", async ({ page }) => {
  await open(page, "mockActivity=picker");
  const card = page.getByRole("region", { name: "Pick a bot" });
  await expect(card.getByRole("heading", { name: "Pick a bot" })).toBeVisible();
  await expect(card.getByRole("button")).toHaveText(["mochi", "quizzy", "Pebble"]);
  // mochi's emoji on its colour, quizzy's first letter (no emoji sent), Pebble's picture.
  await expect(card.getByRole("listitem").nth(0).locator(".dash-pic-emoji")).toHaveText("🎲");
  await expect(card.getByRole("listitem").nth(1).locator(".dash-pic")).toHaveText("q");
  await expect(card.getByRole("listitem").nth(2).locator("img")).toHaveAttribute("src", /^data:image\/svg\+xml/);
  // The whole row opens it.
  await card.getByRole("listitem").nth(2).click({ position: { x: 300, y: 20 } });
  await expect(page.getByRole("heading", { name: "Pick a bot" })).toHaveCount(0);
  await expect(page.getByText("Pebble", { exact: true }).first()).toBeVisible();
  await expect(pages(page).getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("Admin", { exact: true })).toBeVisible();
  // The Settings page a bot is given: the same card, without its own title, since the page's tab says Settings.
  const settings = page.getByRole("region", { name: "Settings" });
  await expect(settings.getByRole("button", { name: "Open settings" })).toBeVisible();
  await expect(settings.getByText("Change this bot's settings on the web.")).toBeVisible();
  await expect(settings.getByRole("heading")).toHaveCount(0);
});

test("Switch bot, where the server menu sits: the picker over the page, the bot on screen checked; another one opens", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await page.getByRole("button", { name: "Switch bot" }).click();
  const dialog = page.getByRole("dialog", { name: "Pick a bot" });
  await expect(dialog.getByRole("button", { name: /^(mochi|quizzy|Pebble)$/ })).toHaveText(["mochi", "quizzy", "Pebble"]);
  await expect(dialog.getByRole("button", { name: "mochi" })).toHaveAttribute("aria-current", "true");
  // The one on screen only closes it; so do Escape and Close.
  await dialog.getByRole("button", { name: "mochi" }).click();
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Switch bot" }).click();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", { name: "Switch bot" }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(dialog).toHaveCount(0);
  // Another: this session's bot from now on, and its pages.
  await page.getByRole("button", { name: "Switch bot" }).click();
  await dialog.getByRole("button", { name: "quizzy" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("quizzy", { exact: true }).first()).toBeVisible();
  await expect(pages(page).getByRole("button", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("cell", { name: "@mika" })).toHaveCount(0);
  await page.getByRole("button", { name: "Switch bot" }).click();
  await expect(dialog.getByRole("button", { name: "quizzy" })).toHaveAttribute("aria-current", "true");
});

test("With only one bot for them in this server there is no Switch bot", async ({ page }) => {
  await open(page, "mockActivityBots=1");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Switch bot" })).toHaveCount(0);
});

test("A page that needs a newer build says so in one line, the web's reload line with no button and no icon", async ({ page }) => {
  await open(page, "mockActivityStale");
  const line = page.getByRole("status").filter({ hasText: "This screen was updated." });
  await expect(line).toHaveText("This screen was updated. Close it and open it again to see the newest version.");
  await expect(line).toHaveClass(/dash-reload/);
  await expect(line.locator("svg, button")).toHaveCount(0);
  const box = (await line.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(40);
  expect(box.height).toBeLessThanOrEqual(46);
  await expect(page.getByRole("button", { name: "Reload" })).toHaveCount(0);
  // The page is still drawn under it.
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
});

test("Picture-in-picture shows the page alone: no top bar, tabs, page title or Switch bot, from the first card 8px in", async ({ page }) => {
  // A frame this short counts as picture-in-picture.
  await page.setViewportSize({ width: 400, height: 225 });
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeAttached();
  await expect(page.locator("html")).toHaveAttribute("data-compact", "");
  await expect(page.getByRole("navigation", { name: "Pages" })).toBeHidden();
  await expect(page.getByRole("button", { name: "Switch bot" })).toBeHidden();
  await expect(page.getByRole("heading", { name: "Leaderboard", level: 2 })).toBeHidden();
  await expect(page.getByText("mochi", { exact: true })).toBeHidden();
  const first = (await page.locator(".dash-body .dash-page > *:visible").first().boundingBox())!;
  expect(first.x).toBe(8);
  expect(first.y).toBe(8);
  // Taller again (Discord's focused view): the frame comes back.
  await page.setViewportSize({ width: 400, height: 700 });
  await expect(page.locator("html")).not.toHaveAttribute("data-compact");
  await expect(page.getByRole("navigation", { name: "Pages" })).toBeVisible();

  // Discord's own layout mode says picture-in-picture: the same, whatever the frame's size.
  await page.setViewportSize({ width: 1280, height: 720 });
  await open(page, "mockActivityLayout=pip");
  await expect(page.locator("html")).toHaveAttribute("data-compact", "");
  await expect(page.getByRole("navigation", { name: "Pages" })).toBeHidden();
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
});

test("The person's picture does nothing in the narrow bar, so it isn't there; the side list keeps their name and role", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.locator(".dash-viewer-pic")).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.locator(".dash-viewer").getByText("Rowan", { exact: true })).toBeVisible();
  await expect(page.locator(".dash-viewer").getByText("Member", { exact: true })).toBeVisible();
});

test("Switch bot on a phone: the frame's sheet from the bottom, the bot on screen checked; another one opens", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await page.getByRole("button", { name: "Switch bot" }).click();
  const sheet = page.getByRole("dialog", { name: "Pick a bot" });
  await expect(sheet).toHaveClass(/dash-sheet/);
  // At the bottom of the screen, its full width.
  const box = (await sheet.boundingBox())!;
  expect(Math.round(box.y + box.height)).toBe(844);
  expect(box.width).toBe(390);
  // Each row: the bot's picture (not read out) and its name.
  await expect(sheet.getByRole("button")).toHaveCount(3);
  for (const name of ["mochi", "quizzy", "Pebble"]) await expect(sheet.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "mochi" })).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await page.getByRole("button", { name: "Switch bot" }).click();
  await sheet.getByRole("button", { name: "quizzy" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByText("quizzy", { exact: true }).first()).toBeVisible();
});

test("Pickers list the server's channels and roles through the Activity's own routes", async ({ page }) => {
  await open(page, "mockActivity=manager&mockPages=kit3&mockActivityPage=giveaways");
  await page.getByRole("button", { name: "Start a giveaway" }).first().click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("combobox", { name: "Post it in" }).click();
  // The list, not the box for a pasted id that a page with no list routes gets.
  await expect(page.getByRole("option", { name: /giveaways/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Channel ID" })).toHaveCount(0);
  await page.getByRole("option", { name: /giveaways/ }).click();
  await dialog.getByRole("combobox", { name: "Who can enter" }).click();
  await expect(page.getByRole("option", { name: /Server Booster/ })).toBeVisible();
});

test("A DM, no bots here, and a session that can't be had each say so in a card of their own", async ({ page }) => {
  // A DM: why, and camelBot's offer, which opens the web's create flow through Discord, counted as from a DM.
  await open(page, "mockActivity=dm");
  await expect(page.getByRole("heading", { name: "Open this in a server" })).toBeVisible();
  await expect(page.getByText("Bot pages only open in servers. Open camelBot in a server channel.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Make your own bot" })).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Make a bot" })).toHaveClass(/bg-brand/);
  await page.getByRole("button", { name: "Make a bot" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/new?ref=discord-activity-dm"]);

  // A member with nothing to open: the same offer, for their own server.
  await open(page, "mockActivity=none");
  await expect(page.getByRole("heading", { name: "No bot pages yet" })).toBeVisible();
  await expect(page.getByText("Bots made with camelBot can have a page here. This server has no page you can open yet.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Make your own bot" })).toBeVisible();
  await expect(page.getByText("Tell camelBot what you want, and it makes the bot for your own server. Free to start.")).toBeVisible();
  await expect(page.getByText("Opens bots.camelai.com")).toBeVisible();
  await expect(page.getByRole("button")).toHaveCount(1);
  await page.getByRole("button", { name: "Make a bot" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/new?ref=discord-activity"]);

  await open(page, "mockActivity=error");
  const alert = page.getByRole("alert");
  await expect(alert.getByRole("heading", { name: "Couldn't open this" })).toBeVisible();
  await expect(alert.getByText("Something went wrong. Try again in a moment.")).toBeVisible();
  await expect.poll(async () => (await calls(page)).sessions).toBe(1);
  // Try again, the one thing to do, is the primary button, and starts from the sign-in.
  await expect(alert.getByRole("button", { name: "Try again" })).toHaveClass(/bg-brand/);
  await alert.getByRole("button", { name: "Try again" }).click();
  await expect.poll(async () => (await calls(page)).sessions).toBe(2);
  await expect(page.getByRole("heading", { name: "Couldn't open this" })).toBeVisible();
  expect((await calls(page)).authorizations).toBe(2);

  // They closed Discord's sign-in window: the same card, and no session was asked for.
  await open(page, "mockActivity=decline");
  await expect(page.getByRole("heading", { name: "Couldn't open this" })).toBeVisible();
  expect((await calls(page)).sessions).toBe(0);
});

test("Nothing to open: someone who runs the server makes a bot for it, and a bot's owner asks camel-builder for its page", async ({ page }) => {
  await open(page, "mockActivity=none-manager");
  await expect(page.getByRole("heading", { name: "No bot pages yet" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Make a bot for this server" })).toBeVisible();
  await expect(page.getByText("Tell camelBot what you want, and it makes the bot for you. Free to start.")).toBeVisible();
  await page.getByRole("button", { name: "Make a bot" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/new?ref=discord-activity"]);

  // Their own bot here has no page: the chat about it on the web, the words in its box for them to send.
  const ask = `?ask=${encodeURIComponent("Add a page that people can open in Discord.")}`;
  await open(page, "mockActivity=none-owner");
  await expect(page.getByRole("heading", { name: "Shift Tracker has no page yet" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Make a bot for this server" })).toHaveCount(0);
  await expect(page.getByRole("button")).toHaveCount(1);
  await page.getByRole("button", { name: "Ask camel-builder" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual([`https://bots.camelai.com/bots/bot_shifts${ask}`]);

  // Two of theirs: each row opens its own chat.
  await open(page, "mockActivity=none-owners");
  const list = page.getByRole("region", { name: "Your bots" });
  await expect(list.getByRole("heading", { name: "Your bots here have no page yet" })).toBeVisible();
  await expect(list.getByRole("button")).toHaveText(["Pebble", "Shift Tracker"]);
  await list.getByRole("button", { name: "Pebble" }).click();
  await expect.poll(async () => (await calls(page)).links).toEqual([`https://bots.camelai.com/bots/bot_pebble${ask}`]);
});

test("The words are in the person's Discord language", async ({ page }) => {
  await open(page, "mockActivity=dm&mockActivityLocale=de");
  await expect(page.getByRole("heading", { name: "Öffne das in einem Server" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await open(page, "mockActivity=member&mockActivityLocale=pt-BR");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.getByText("Membro", { exact: true })).toBeVisible();
});

test("A link opens through Discord's own step, and the frame stays where it is", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  const before = page.url();
  await page.getByRole("link", { name: "Made with camelAI" }).first().click();
  await expect.poll(async () => (await calls(page)).links).toEqual(["https://bots.camelai.com/"]);
  expect(page.url()).toBe(before);
  expect(page.context().pages()).toHaveLength(1);
});

test("The session is renewed 5 minutes before it ends, and the page on screen stays", async ({ page }) => {
  // A session of 5 minutes and 1 second: renewed after about a second.
  await open(page, "mockActivityExpires=301");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect.poll(async () => (await calls(page)).sessions, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  expect((await calls(page)).authorizations).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Couldn't open this" })).toHaveCount(0);
});

test("A session that can't be renewed is gone: the page gives way to Couldn't open this", async ({ page }) => {
  await open(page, "mockActivityExpires=301&mockActivityRenew=fail");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Couldn't open this" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("cell", { name: "@mika" })).toHaveCount(0);
});

test("It runs under the Activity's Content-Security-Policy (src/app/static.ts) with nothing refused", async ({ page }) => {
  const policy = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://cdn.discordapp.com https://media.discordapp.net; connect-src 'self'; font-src 'self' data:";
  await page.route(/\/activity\.html/, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), "content-security-policy": policy } });
  });
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { refused: string[] }).refused = seen;
    document.addEventListener("securitypolicyviolation", (event) => seen.push(`${event.violatedDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}:${event.columnNumber}`));
  });
  // Each page load keeps its own list.
  const refused = () => page.evaluate(() => (window as unknown as { refused: string[] }).refused);
  await open(page, "mockActivity=manager");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await page.getByRole("tab", { name: "Manage" }).click();
  await expect(page.getByRole("button", { name: "Open settings" })).toBeVisible();
  await page.getByRole("button", { name: "Switch bot" }).click();
  await expect(page.getByRole("dialog", { name: "Pick a bot" })).toBeVisible();
  expect(await refused()).toEqual([]);
  await open(page, "mockActivity=picker");
  await expect(page.getByRole("listitem").nth(2).locator("img")).toBeVisible();
  await page.getByRole("button", { name: "Pebble" }).click();
  await expect(pages(page).getByRole("button", { name: "Settings" })).toBeVisible();
  expect(await refused()).toEqual([]);
});

test("A live page fetches its data again every 15 seconds while it is shown, and not while Discord hides it", async ({ page }) => {
  await page.clock.install();
  await open(page);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  await page.evaluate(() => {
    const w = window as unknown as { api: Record<string, (...args: unknown[]) => unknown>; dataAsked: number };
    w.dataAsked = 0;
    const ask = w.api.botPageData!;
    w.api.botPageData = (...args: unknown[]) => { w.dataAsked++; return ask.apply(w.api, args); };
  });
  const asked = () => page.evaluate(() => (window as unknown as { dataAsked: number }).dataAsked);
  await page.clock.fastForward(10_000);
  expect(await asked()).toBe(0);
  await page.clock.fastForward(6_000);
  await expect.poll(asked).toBeGreaterThan(0);

  // Hidden (another channel, Discord minimised): nothing more is asked for.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    (window as unknown as { dataAsked: number }).dataAsked = 0;
  });
  await page.clock.fastForward(46_000);
  await page.waitForTimeout(200);
  expect(await asked()).toBe(0);
});
