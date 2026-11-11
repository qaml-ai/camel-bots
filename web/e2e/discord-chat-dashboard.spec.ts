import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The preview window's Dashboard side, next to the bot's test channel: the switch, the draft's pages, things to fix,
 * "can't show", and a new bot's start card. mochi has two pages; penny has none of its own.
 */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
/** The preview window, which is named for the side it shows. */
const panel = (page: Page, bot: string) => page.getByRole("region", { name: new RegExp(`^${bot}'s (test channel|dashboard)$`) });
const sides = (page: Page, bot: string) => panel(page, bot).getByRole("navigation", { name: "Preview" });
const channelSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: `try-${bot}` });
const dashboardSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: /^Dashboard/ });
const mine = (page: Page, text: string) => page.getByRole("article", { name: "Rowan" }).filter({ hasText: text });
const fullSize = (page: Page, bot: string) => panel(page, bot).getByRole("link", { name: "Open full size" });
const toFix = (page: Page, bot: string) => panel(page, bot).getByRole("region", { name: "Things to fix" });
/** A page in the window's row of pages. */
const tab = (page: Page, bot: string, title: string) => panel(page, bot).getByRole("navigation", { name: "Pages" }).getByRole("button", { name: title });
/** How a control draws its focus just now: its outline's style, and its shadow (a ring drawn as one). */
const focusRing = (control: Locator) => control.evaluate((el) => [getComputedStyle(el).outlineStyle, getComputedStyle(el).boxShadow]);

/**
 * Watches the unsaved bar from before the page loads: each time the bar says its line ("Save or reset your changes
 * first.", put in anew for each press held back) it notes whether its box was red as it said it. The red lasts 1.4s
 * from the last press, and a busy machine can spend that between a press and the test's next look, so the test reads
 * this note, which stays.
 */
const watchBar = (page: Page) => page.addInitScript(() => {
  const seen = window as unknown as { asks: boolean[] };
  seen.asks = [];
  // Called right after the line goes in, in the same task, so before anything the bar's timer does.
  new MutationObserver(records => {
    for (const node of records.flatMap(record => [...record.addedNodes])) {
      const box = node instanceof Element && node.matches(".dash-save > [role=alert]") ? node.parentElement?.querySelector(".dash-save-box") : null;
      if (!box) continue;
      const probe = box.appendChild(document.createElement("i"));
      probe.style.backgroundColor = "var(--destructive)";
      const want = getComputedStyle(probe).backgroundColor;
      probe.remove();
      seen.asks.push(getComputedStyle(box).backgroundColor === want);
    }
  }).observe(document, { childList: true, subtree: true });
});
/** Each time the bar said its line so far, whether its box was red then (watchBar). */
const asks = (page: Page) => page.evaluate(() => (window as unknown as { asks: boolean[] }).asks);

const WARNING = 'ui/index.tsx: "rank" isn\'t a field of bot.data("top") (fields: user_id, points)';

/** The chat, with `bot`'s preview window beside it. `mode`: the mock's switches (`&pagesDraft=gaps`). */
const open = async (page: Page, bot: string, mode = "") => {
  await page.goto(`/?mock=seeded&fast${mode}`);
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await message(page).fill(`@${bot} `);
  await expect(panel(page, bot)).toBeVisible();
};

test("the preview window has two sides, and remembers the one picked for each bot", { tag: "@smoke" }, async ({ page }) => {
  await open(page, "mochi");
  const mochi = panel(page, "mochi");
  // It opens on the channel, as before.
  await expect(channelSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(dashboardSide(page, "mochi")).not.toHaveAttribute("aria-current", "page");
  await expect(mochi.getByRole("heading", { name: "Welcome to #try-mochi!" })).toBeVisible();

  // The link to the bot's own page is "Manage" now: "Dashboard" is the window's other side.
  await expect(mochi.getByRole("link", { name: "Manage", exact: true })).toHaveAttribute("href", "/bots/bot_mochi");
  await expect(mochi.getByRole("link", { name: "Dashboard" })).toHaveCount(0);

  // What was typed in the channel stays there under the dashboard.
  const field = mochi.getByRole("combobox", { name: "Message #try-mochi" });
  await field.fill("half a thought");

  await dashboardSide(page, "mochi").click();
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(mochi.getByText("Test data. Only you see this.")).toBeVisible();
  await expect(mochi.getByRole("log", { name: "Messages in #try-mochi" })).toBeHidden();
  await expect(field).toBeHidden();
  // The draft's pages, and the page as the draft has it (one player in the test server).
  await expect(mochi.getByRole("button", { name: /Leaderboard$/ })).toBeVisible();
  await expect(mochi.getByRole("button", { name: /Tickets$/ })).toBeVisible();
  await expect(mochi.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await expect(mochi.getByRole("cell", { name: "@mika" })).toHaveCount(0);

  // The page on its own, as the draft: a plain link, to the page that is open.
  await expect(fullSize(page, "mochi")).toHaveAttribute("href", "/bots/bot_mochi/dashboard?preview=true&page=index");
  await mochi.getByRole("button", { name: /Tickets$/ }).click();
  await expect(mochi.getByText("No open tickets")).toBeVisible();
  await expect(fullSize(page, "mochi")).toHaveAttribute("href", "/bots/bot_mochi/dashboard?preview=true&page=tickets");

  // Back, and the channel is as it was left.
  await channelSide(page, "mochi").click();
  await expect(field).toHaveValue("half a thought");
  await expect(mochi.getByText("Test data. Only you see this.")).toHaveCount(0);
  await dashboardSide(page, "mochi").click();

  // Another bot's window is on its own side.
  await message(page).fill("@penny ");
  await expect(channelSide(page, "penny")).toHaveAttribute("aria-current", "page");
  await expect(panel(page, "penny").getByRole("heading", { name: "Welcome to #try-penny!" })).toBeVisible();

  // And after a reload each is where it was left.
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await message(page).fill("@penny ");
  await expect(channelSide(page, "penny")).toHaveAttribute("aria-current", "page");
  await message(page).fill("@mochi ");
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(panel(page, "mochi").getByText("Test data. Only you see this.")).toBeVisible();
});

test("unsaved settings keep the Dashboard side: the channel waits for Save or Reset, and the bar says so", async ({ page }) => {
  await watchBar(page);
  await open(page, "mochi");
  const mochi = panel(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await mochi.getByRole("tab", { name: "Manage" }).click();
  const enabled = mochi.getByRole("switch").first();
  const was = await enabled.isChecked();
  await enabled.click();
  const box = mochi.locator(".dash-save-box");
  await expect(box).toBeVisible();
  const said = mochi.getByRole("alert").filter({ hasText: "Save or reset your changes first." });
  await expect(said).toHaveCount(0);

  // The "# channel" side would take the page away: the press does not happen, and the bar asks for attention.
  await channelSide(page, "mochi").click();
  await expect(said).toHaveCount(1);
  expect(await asks(page)).toEqual([true]);
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(enabled).toBeChecked({ checked: !was });
  // Another page of the dashboard, the same way.
  await tab(page, "mochi", "Tickets").click();
  await expect(tab(page, "mochi", "Leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(enabled).toBeChecked({ checked: !was });

  // After Reset the same press goes to the channel.
  await mochi.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(box).toHaveCount(0);
  await channelSide(page, "mochi").click();
  await expect(channelSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(mochi.getByRole("heading", { name: "Welcome to #try-mochi!" })).toBeVisible();
});

test("unsaved settings: \"Manage\" waits for Save or Reset too, and the pencil still writes in the chat's box", async ({ page }) => {
  await watchBar(page);
  await open(page, "mochi");
  const mochi = panel(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await mochi.getByRole("tab", { name: "Manage" }).click();
  const enabled = mochi.getByRole("switch").first();
  const was = await enabled.isChecked();
  await enabled.click();
  const box = mochi.locator(".dash-save-box");
  await expect(box).toBeVisible();
  const said = mochi.getByRole("alert").filter({ hasText: "Save or reset your changes first." });

  // The pencil only writes in the chat's box here, and the window stays beside it as it is: nothing is held back.
  await mochi.getByRole("button", { name: "Ask camel-builder to change mochi" }).click();
  await expect(message(page)).toBeFocused();
  await expect(said).toHaveCount(0);
  await expect(box).toBeVisible();
  await expect(enabled).toBeChecked({ checked: !was });

  // "Manage" would leave the chat for the bot's own page: the press does not happen, and the bar asks for attention.
  const manage = mochi.getByRole("link", { name: "Manage", exact: true });
  await manage.click();
  await expect(said).toHaveCount(1);
  expect(await asks(page)).toEqual([true]);
  await expect(page).not.toHaveURL(/\/bots\//);
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(enabled).toBeChecked({ checked: !was });

  // After Reset the same press goes to the bot's page.
  await mochi.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(box).toHaveCount(0);
  await manage.click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
});

test("a window exactly 900px wide: the preview stands beside the chat, without a phone's Try button and back arrow", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await open(page, "mochi");
  const mochi = panel(page, "mochi");
  // Both are in view at once, so there is nothing to open and nothing to go back to.
  await expect(message(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Try mochi in its test channel" })).toBeHidden();
  await expect(mochi.getByRole("button", { name: "Back to the chat" })).toBeHidden();
  // The window's top row has its room back: Manage stays on the first line, level with the bot's name the row starts
  // with, and with the dashboard looked at as someone else too.
  const level = () => mochi.getByRole("link", { name: "Manage", exact: true }).evaluate(manage => {
    const middle = (part: Element) => (part.getBoundingClientRect().top + part.getBoundingClientRect().bottom) / 2;
    const first = [...manage.parentElement!.children].find(part => part.getClientRects().length > 0)!;
    return Math.abs(middle(manage) - middle(first));
  });
  await expect.poll(level).toBeLessThan(4);
  await dashboardSide(page, "mochi").click();
  await mochi.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "You, as a server admin" }).click();
  await expect(mochi.getByRole("status").filter({ hasText: "Viewing as" })).toBeVisible();
  await expect.poll(level).toBeLessThan(4);
});

test("Add a page starts the message to camel-builder, for the person to finish", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await panel(page, "mochi").getByRole("button", { name: "Add a page" }).click();
  await expect(message(page)).toHaveValue("@mochi Add a page to mochi's dashboard that ");
  await expect(message(page)).toBeFocused();
  // Nothing was sent.
  await expect(mine(page, "Add a page to mochi's dashboard")).toHaveCount(0);
});

test("the row of pages stays where it was scrolled to while the window draws again", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await expect(tab(page, "mochi", "Leaderboard")).toHaveAttribute("aria-current", "page");
  const row = panel(page, "mochi").locator(".dash-pages-row");
  // Narrow enough to scroll, and scrolled away from the open page.
  await row.evaluate((el) => { (el as HTMLElement).style.maxWidth = "200px"; el.scrollLeft = el.scrollWidth; });
  const at = await row.evaluate((el) => el.scrollLeft);
  expect(at).toBeGreaterThan(0);
  // Each key typed draws the window again, with the same pages as a new list.
  await message(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.type("make it louder");
  await expect(message(page)).toHaveValue("@mochi make it louder");
  expect(await row.evaluate((el) => el.scrollLeft)).toBe(at);
});

test("a bot with no pages of its own gets the start card, and its two buttons", async ({ page }) => {
  await open(page, "penny");
  await dashboardSide(page, "penny").click();
  const card = panel(page, "penny").getByRole("region", { name: "Add pages" });
  await expect(card.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  await expect(card).toContainText("Pages your members and admins open on the web.");
  await expect(card.getByRole("button")).toHaveText(["Suggest some pages", "Something else"]);
  // Nothing to fix on a dashboard nobody wrote.
  await expect(toFix(page, "penny")).toHaveCount(0);
  // penny has no setting either, so the card stands alone: no empty Settings page under it asks a second time. The
  // page's place in the row stays.
  await expect(tab(page, "penny", "Settings")).toBeVisible();
  await expect(panel(page, "penny").getByText("No settings yet.")).toHaveCount(0);
  await expect(panel(page, "penny").getByText("Ask camel-builder to add one.")).toHaveCount(0);
  await expect(panel(page, "penny").getByText("Test data. Only you see this.")).toBeVisible();

  // "Something else" starts the message and leaves the rest to the person.
  await card.getByRole("button", { name: "Something else" }).click();
  await expect(message(page)).toHaveValue("@penny Add a page to penny's dashboard that ");
  await expect(message(page)).toBeFocused();
  await expect(mine(page, "Add a page to penny's dashboard")).toHaveCount(0);

  // "Suggest some pages" asks camel-builder at once.
  await card.getByRole("button", { name: "Suggest some pages" }).click();
  await expect(mine(page, "@penny Suggest three pages for penny's dashboard.")).toHaveCount(1);
});

test("things to fix: one closed line above the page, its details, and a button that asks camel-builder to fix them", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  const fix = toFix(page, "mochi");
  const line = fix.getByRole("button", { name: /thing to fix on this dashboard\./ });
  await expect(line).toContainText("1 thing to fix on this dashboard.");
  await expect(line).toContainText("Details");
  // Closed until asked.
  await expect(line).toHaveAttribute("aria-expanded", "false");
  await expect(fix.locator("ul")).toBeHidden();
  // The line is above the page, one row tall.
  const note = panel(page, "mochi").getByText("Test data. Only you see this.");
  await expect.poll(async () => (await fix.boundingBox())!.height).toBe(44);
  await expect.poll(async () => {
    const lineBox = (await fix.boundingBox())!;
    return lineBox.y + lineBox.height - (await note.boundingBox())!.y;
  }).toBeLessThanOrEqual(0);

  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  // The owner reads plain words that name the page. The checker's own text goes to camel-builder alone.
  await expect(fix.getByRole("listitem")).toHaveText(['Part of "Leaderboard" hasn\'t been checked yet.']);
  await expect(fix).not.toContainText("ui/index.tsx");

  await fix.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "Fix these on mochi's dashboard:");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText(`@mochi Fix these on mochi's dashboard: ${WARNING}`);
});

test("a message that could not be sent is said by the button that sent it, and the next press sends it", async ({ page }) => {
  // The first send never starts (as when the person's language could not be saved first: api/builder-chat.ts).
  await open(page, "mochi", "&mockSend=fail");
  await dashboardSide(page, "mochi").click();
  const fix = toFix(page, "mochi");
  const ask = fix.getByRole("button", { name: "Ask camel-builder to fix" });
  await ask.click();
  await expect(fix.getByRole("alert")).toHaveText("We couldn't reach camel bots. Check your connection and try again.");
  await expect(mine(page, "Fix these on mochi's dashboard:")).toHaveCount(0);
  // The button is on again, and the next press sends it.
  await expect(ask).toBeEnabled();
  await ask.click();
  await expect(mine(page, "Fix these on mochi's dashboard:")).toHaveCount(1);
  await expect(fix.getByRole("alert")).toHaveCount(0);
});

test("things to fix name what a page shows that the bot keeps no track of", async ({ page }) => {
  await open(page, "mochi", "&pagesDraft=gaps");
  await dashboardSide(page, "mochi").click();
  const fix = toFix(page, "mochi");
  const line = fix.getByRole("button", { name: /things to fix on this dashboard\./ });
  await expect(line).toContainText("3 things to fix on this dashboard.");
  // The sentence is never cut, at a wide window or a narrow one: the button goes under it when the two don't fit.
  // Whole means on its one line too: words that wrapped would pass the first two checks whatever was cut.
  const whole = () => line.getByText("3 things to fix on this dashboard.").evaluate(el => {
    const words = document.createRange();
    words.selectNodeContents(el);
    return el.scrollWidth <= el.clientWidth && getComputedStyle(el).textOverflow !== "ellipsis" && words.getClientRects().length === 1;
  });
  await expect.poll(whole).toBe(true);
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect.poll(whole).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await line.click();
  await expect(fix.getByRole("listitem")).toHaveText([
    'Leaderboard. "Best streak" is empty. mochi doesn\'t keep track of it yet.',
    'Leaderboard. The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.',
    'Part of "Leaderboard" hasn\'t been checked yet.',
  ]);

  await fix.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "Fix these on mochi's dashboard:");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('Leaderboard. "Best streak" is empty. mochi doesn\'t keep track of it yet.');
  await expect(sent).toContainText('Leaderboard. The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.');
  await expect(sent).toContainText(WARNING);
});

test("Open full size keeps who the dashboard is looked at as, and Back to chat is the owner's again", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  const mochi = panel(page, "mochi");
  await mochi.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Sam, a member" }).click();
  await expect(tab(page, "mochi", "Leaderboard")).toHaveAttribute("aria-current", "page");
  await fullSize(page, "mochi").click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi\/dashboard\?preview=true&page=index&as=member$/);
  await expect(page.getByRole("status").filter({ hasText: "Viewing as" })).toContainText("Viewing as Sam, a member.");
  await expect(page.getByRole("button", { name: "View as Sam, a member", exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: /Tickets$/ })).toHaveCount(0);

  // One direction is enough: back in the chat, the window shows the draft as its owner has it.
  await page.getByRole("button", { name: "Back to chat" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(mochi.getByRole("button", { name: "View as you, the owner", exact: true })).toBeVisible();
  await expect(mochi.getByRole("status").filter({ hasText: "Viewing as" })).toHaveCount(0);
  await expect(tab(page, "mochi", "Tickets")).toBeVisible();
});

test("View as: the draft's pages as a member or a server admin has them, under a bar that says so", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  const mochi = panel(page, "mochi");
  await expect(tab(page, "mochi", "Tickets")).toBeVisible();
  await mochi.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await expect(page.getByRole("menuitemradio")).toContainText(["You, the owner", "You, as a server admin", "Sam, a member"]);
  await page.getByRole("menuitemradio", { name: "Sam, a member" }).click();
  const bar = mochi.getByRole("status").filter({ hasText: "Viewing as" });
  await expect(bar).toHaveText(/Viewing as Sam, a member\. Pages Sam can't open are hidden\./);
  // "Add a page" is the builder's own: gone while the dashboard is shown as someone else has it.
  const add = mochi.getByRole("button", { name: "Add a page" });
  await expect(add).toHaveCount(0);
  // So are the things to fix: the bar sits straight under the window's top row.
  await expect(toFix(page, "mochi")).toHaveCount(0);
  const asSam = mochi.getByRole("button", { name: "View as Sam, a member", exact: true });
  // The menu hands focus back to its button, and after a click the button shows no ring: a ring is the keyboard's.
  await expect(asSam).toBeFocused();
  expect(await focusRing(asSam)).toEqual(["none", "none"]);
  // The admins' pages are gone from the row, and the page left is drawn as a member gets it.
  await expect(tab(page, "mochi", "Leaderboard")).toHaveAttribute("aria-current", "page");
  await expect(tab(page, "mochi", "Tickets")).toHaveCount(0);
  await expect(tab(page, "mochi", "Game night")).toHaveCount(0);
  await expect(mochi.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await expect(asSam).toContainText("Sam");
  // The page at full size is still a link, and it keeps the view: it opens as Sam has it.
  await expect(fullSize(page, "mochi")).toHaveAttribute("href", "/bots/bot_mochi/dashboard?preview=true&page=index&as=member");

  await bar.getByRole("button", { name: "Back to you" }).click();
  await expect(bar).toHaveCount(0);
  // The owner's own view is the address without it.
  await expect(fullSize(page, "mochi")).not.toHaveAttribute("href", /[?&]as=/);
  await expect(add).toBeVisible();
  await expect(toFix(page, "mochi")).toBeVisible();
  await expect(tab(page, "mochi", "Tickets")).toBeVisible();
  await expect(tab(page, "mochi", "Game night")).toBeVisible();

  await mochi.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "You, as a server admin" }).click();
  // The draft's Game night is only its owner's: an admin's row is without it, and the bar says what is hidden.
  await expect(bar).toHaveText(/Viewing as a server admin\. Pages only you can open are hidden\./);
  await expect(fullSize(page, "mochi")).toHaveAttribute("href", /[?&]as=admin$/);
  await expect(add).toHaveCount(0);
  await expect(toFix(page, "mochi")).toHaveCount(0);
  await expect(tab(page, "mochi", "Tickets")).toBeVisible();
  await expect(tab(page, "mochi", "Game night")).toHaveCount(0);

  // A bot with only the Settings page it was given: a member has no page at all, and the start card is its owner's.
  await message(page).fill("@penny ");
  await dashboardSide(page, "penny").click();
  const penny = panel(page, "penny");
  const card = penny.getByRole("region", { name: "Add pages" });
  await expect(card).toBeVisible();
  await penny.getByRole("button", { name: "View as you, the owner", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Sam, a member" }).click();
  await expect(penny.getByText("Nothing here yet.", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(fullSize(page, "penny")).toHaveAttribute("aria-disabled", "true");
  await penny.getByRole("status").filter({ hasText: "Viewing as" }).getByRole("button", { name: "Back to you" }).click();
  await expect(card).toBeVisible();
  await expect(penny.getByText("Nothing here yet")).toHaveCount(0);
});

test("a reply that changed a page gets a button that opens the Dashboard side on that page", async ({ page }) => {
  await open(page, "mochi");
  await message(page).fill("@mochi Sort the Tickets page by age");
  await message(page).press("Enter");
  // Under camel-builder's reply, named as the draft names the page now.
  const log = page.getByRole("log", { name: "Messages with camel-builder" });
  const button = log.getByRole("button", { name: "Open Tickets", exact: true });
  await expect(button).toBeVisible();
  await expect(log.getByRole("button", { name: "Open Leaderboard", exact: true })).toHaveCount(0);
  // The window stays on the channel until asked.
  await expect(channelSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await button.click();
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(tab(page, "mochi", "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(panel(page, "mochi").getByText("No open tickets")).toBeVisible();

  // A bot with no page of its own changed none: nothing to open under that reply.
  await message(page).fill("@penny Add a page to the dashboard");
  await message(page).press("Enter");
  await expect(mine(page, "@penny Add a page to the dashboard")).toHaveCount(1);
  // Its reply is in, and the only "Open" button in the chat is still the one from before.
  await expect(log.getByRole("article", { name: "camel-builder" }).last()).toContainText("@penny");
  await expect(log.getByRole("button", { name: /^Open / })).toHaveText(["Open Tickets"]);
});

test("Open <page> wins over another bot named in the message box: the window goes to the button's bot and is kept there, and the words stay", async ({ page }) => {
  await open(page, "mochi");
  await message(page).fill("@mochi Sort the Tickets page by age");
  await message(page).press("Enter");
  const button = page.getByRole("log", { name: "Messages with camel-builder" }).getByRole("button", { name: "Open Tickets", exact: true });
  await expect(button).toBeVisible();
  // Another bot is being written to, so the window shows that one.
  await message(page).fill("@penny make it greet people");
  await expect(panel(page, "penny")).toBeVisible();
  await expect(panel(page, "mochi")).toHaveCount(0);

  await button.click();
  await expect(panel(page, "mochi")).toBeVisible();
  await expect(panel(page, "penny")).toHaveCount(0);
  await expect(dashboardSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(tab(page, "mochi", "Tickets")).toHaveAttribute("aria-current", "page");
  await expect(panel(page, "mochi").getByRole("button", { name: /^Testing mochi, kept here/ })).toBeVisible();
  await expect(message(page)).toHaveValue("@penny make it greet people");
});

test("a draft with a problem: the dashboard can't be shown, and camel-builder is one button away", async ({ page }) => {
  await open(page, "mochi", "&pagesDraft=broken");
  await dashboardSide(page, "mochi").click();
  const mochi = panel(page, "mochi");
  await expect(mochi.getByRole("heading", { name: "Can't show the dashboard yet." })).toBeVisible();
  await expect(mochi).toContainText("The latest change has a problem. camel-builder can fix it.");
  // No pages, so none of what goes with them.
  await expect(mochi.getByRole("button", { name: "Add a page" })).toHaveCount(0);
  await expect(mochi.getByText("Test data. Only you see this.")).toHaveCount(0);
  await expect(toFix(page, "mochi")).toHaveCount(0);
  await expect(fullSize(page, "mochi")).toHaveAttribute("aria-disabled", "true");
  expect(await fullSize(page, "mochi").getAttribute("href")).toBeNull();
  // The window's two sides still work.
  await expect(channelSide(page, "mochi")).toBeVisible();

  // The check has no words for this problem (it reads the saved code), so there are no details to open: the card's
  // own words stand, and the server's sentence is not shown.
  await expect(mochi.getByRole("button", { name: "Details", exact: true })).toHaveCount(0);
  await expect(mochi).not.toContainText("Fix the draft before opening its preview");

  await mochi.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "The dashboard can't be shown.");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("@mochi The dashboard can't be shown. Find what is wrong and fix it.");
});

test("a white dot on Dashboard says a page changed since you looked, and goes once you look", async ({ page }) => {
  await open(page, "mochi");
  const dot = sides(page, "mochi").getByRole("img", { name: "Changed since you looked" });
  // Never opened here: nothing to compare, so no dot (and no pages read).
  await expect(dot).toHaveCount(0);
  await dashboardSide(page, "mochi").click();
  // Looked at: where each page stood is kept for this bot.
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("camel-bots:dashboard-seen"))).toContain("mock-tickets");
  await channelSide(page, "mochi").click();
  await expect(dot).toHaveCount(0);

  // The leaderboard's file changed while the channel was showing.
  await open(page, "mochi", "&pagesDraft=gaps");
  await expect(channelSide(page, "mochi")).toHaveAttribute("aria-current", "page");
  await expect(dot).toBeVisible();
  await dashboardSide(page, "mochi").click();
  await expect(dot).toHaveCount(0);
  await expect(toFix(page, "mochi")).toContainText("3 things to fix on this dashboard.");
  // Seen now: back on the channel there is no dot.
  await channelSide(page, "mochi").click();
  await expect(panel(page, "mochi").getByRole("heading", { name: "Welcome to #try-mochi!" })).toBeVisible();
  await expect(dot).toHaveCount(0);
});

test("the two sides ring for the keyboard, around the pill and with room for it, and not after a click", async ({ page }) => {
  await open(page, "mochi");
  const row = (await sides(page, "mochi").locator("xpath=..").boundingBox())!;
  for (const side of [channelSide(page, "mochi"), dashboardSide(page, "mochi")]) {
    // The Tab stop just before it, then a real Tab onto it.
    await side.evaluate((element: HTMLElement) => {
      const stops = [...document.querySelectorAll<HTMLElement>("a[href], button:not([disabled]), input:not([disabled]), textarea, summary, [tabindex]")].filter(
        (stop) => stop.tabIndex >= 0 && stop.getClientRects().length > 0,
      );
      stops[stops.indexOf(element) - 1]!.focus();
    });
    await page.keyboard.press("Tab");
    await expect(side).toBeFocused();
    const pill = side.locator(":scope > span");
    await expect(pill).toHaveCSS("outline-style", "solid");
    await expect(pill).toHaveCSS("outline-width", "2px");
    await expect(pill).toHaveCSS("outline-offset", "2px");
    // 2px out and 2px wide: the ring stays inside the row.
    const box = (await pill.boundingBox())!;
    expect(box.y - 4).toBeGreaterThanOrEqual(row.y);
    expect(box.y + box.height + 4).toBeLessThanOrEqual(row.y + row.height);
    expect(box.x - 4).toBeGreaterThanOrEqual(row.x);
  }
  // A click from the message box (a text box counts as keyboard focus): no ring.
  await message(page).click();
  await dashboardSide(page, "mochi").click();
  await expect(dashboardSide(page, "mochi")).toBeFocused();
  await expect(dashboardSide(page, "mochi").locator(":scope > span")).toHaveCSS("outline-style", "none");
  await expect(dashboardSide(page, "mochi")).toHaveCSS("outline-style", "none");
});

test("the Dashboard side opens on the page that changed", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  // Last looked when the tickets page was another build of itself.
  await page.evaluate(() => window.localStorage.setItem("camel-bots:dashboard-seen", JSON.stringify({ bot_mochi: { index: "mock-leaderboard", tickets: "an-older-build" } })));
  await open(page, "mochi");
  await expect(sides(page, "mochi").getByRole("img", { name: "Changed since you looked" })).toBeVisible();
  await dashboardSide(page, "mochi").click();
  await expect(panel(page, "mochi").getByText("No open tickets")).toBeVisible();
  await expect(fullSize(page, "mochi")).toHaveAttribute("href", "/bots/bot_mochi/dashboard?preview=true&page=tickets");
});

test("Next and a page's number bring the list's top back into view, in the window's page that starts well down the screen", async ({ page }) => {
  await open(page, "mochi", "&mockPages=kit2");
  const mochi = panel(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await tab(page, "mochi", "Moderation").click();
  await mochi.getByRole("tab", { name: "History" }).click();
  const history = mochi.getByRole("tabpanel", { name: "History" });
  const count = history.getByText(/^Showing \d/);
  await expect(count).toHaveText(/^Showing 1–10 of /);
  await expect(mochi.locator('[aria-busy="true"]')).toHaveCount(0);
  const box = async (of: Locator) => (await of.boundingBox())!;
  // The page scrolls in its own box, under the window's top rows (the bot's name and its pages), so what can be seen
  // of it starts well down the screen.
  const room = mochi.locator(".dash-main");
  const seen = await box(room);
  expect(seen.y).toBeGreaterThan(100);
  const windowTop = (await box(mochi)).y;
  const search = history.getByRole("searchbox");
  const first = history.getByRole("listitem").first();
  for (const [press, shows, firstCase] of [["Next", "11–20", "Case 1230"], ["Page 3", "21–30", "Case 1220"]] as const) {
    // Scrolled down to the pager, as someone does to press it: the list's top (its search) is above what the box
    // shows, though still on the screen, which is what a check against the screen's top alone missed.
    await history.locator(".dash-pager-row").evaluate((pager) => {
      const main = pager.closest(".dash-main")!;
      main.scrollTop += pager.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom + 8;
    });
    const above = (await box(search)).y;
    expect(above, "the search is above the page's box before the press").toBeLessThan(seen.y);
    expect(above, "the search is still on the screen before the press").toBeGreaterThan(0);

    await history.getByRole("navigation", { name: "Pages" }).getByRole("button", { name: press, exact: true }).click();
    await expect(count).toHaveText(new RegExp(`^Showing ${shows} of `));
    await expect(history.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(first).toContainText(firstCase);
    // The list's top came into view: the search and the new page's first row are inside what the box shows.
    await expect.poll(async () => (await box(search)).y - seen.y, { message: "the search's top, below the box's top" }).toBeGreaterThanOrEqual(-1);
    const row = await box(first);
    expect(row.y + row.height, "the first row's bottom, above the box's bottom").toBeLessThanOrEqual(seen.y + seen.height);
    // Only the page moved: the window and the page's box are where they were.
    expect((await box(mochi)).y).toBe(windowTop);
    expect((await box(room)).y).toBe(seen.y);
  }
});
