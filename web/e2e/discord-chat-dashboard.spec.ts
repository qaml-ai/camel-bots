import { expect, test, type Page } from "@playwright/test";

/**
 * The preview window's Dashboard side, next to the bot's test channel: the switch, the draft's pages, things to fix,
 * "can't show", and a new bot's start card. mochi has two pages; penny has none of its own.
 */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const sides = (page: Page, bot: string) => panel(page, bot).getByRole("navigation", { name: "Preview" });
const channelSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: `try-${bot}` });
const dashboardSide = (page: Page, bot: string) => sides(page, bot).getByRole("button", { name: /^Dashboard/ });
const mine = (page: Page, text: string) => page.getByRole("article", { name: "Rowan" }).filter({ hasText: text });
const fullSize = (page: Page, bot: string) => panel(page, bot).getByRole("link", { name: "Open full size" });
const toFix = (page: Page, bot: string) => panel(page, bot).getByRole("region", { name: "Things to fix" });

const WARNING = 'ui/index.tsx: "rank" isn\'t a field of bot.data("top") (fields: user_id, points)';

/** The chat, with `bot`'s preview window beside it. `mode`: the mock's switches (`&pagesDraft=gaps`). */
const open = async (page: Page, bot: string, mode = "") => {
  await page.goto(`/?mock=seeded&fast${mode}`);
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await message(page).fill(`@${bot} `);
  await expect(panel(page, bot)).toBeVisible();
};

test("the preview window has two sides, and remembers the one picked for each bot", async ({ page }) => {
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

test("Add a page starts the message to camel-builder, for the person to finish", async ({ page }) => {
  await open(page, "mochi");
  await dashboardSide(page, "mochi").click();
  await panel(page, "mochi").getByRole("button", { name: "Add a page" }).click();
  await expect(message(page)).toHaveValue("@mochi Add a page to mochi's dashboard that ");
  await expect(message(page)).toBeFocused();
  // Nothing was sent.
  await expect(mine(page, "Add a page to mochi's dashboard")).toHaveCount(0);
});

test("a bot with no pages of its own gets the start card, and its two buttons", async ({ page }) => {
  await open(page, "penny");
  await dashboardSide(page, "penny").click();
  const card = panel(page, "penny").getByRole("region", { name: "Add pages" });
  await expect(card.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  await expect(card).toContainText("Pages your members and admins open on the web. Pick one to start.");
  await expect(card.getByRole("button")).toHaveText(["Suggest some pages", "Something else"]);
  // Nothing to fix on a dashboard nobody wrote.
  await expect(toFix(page, "penny")).toHaveCount(0);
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
  const lineBox = (await fix.boundingBox())!, note = (await panel(page, "mochi").getByText("Test data. Only you see this.").boundingBox())!;
  expect(lineBox.height).toBe(44);
  expect(lineBox.y + lineBox.height).toBeLessThanOrEqual(note.y);

  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  // The checker's warning, word for word.
  await expect(fix.getByRole("listitem")).toHaveText([WARNING]);

  await fix.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "Fix these on mochi's dashboard:");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText(`@mochi Fix these on mochi's dashboard: ${WARNING}`);
});

test("things to fix name what a page shows that the bot keeps no track of", async ({ page }) => {
  await open(page, "mochi", "&pagesDraft=gaps");
  await dashboardSide(page, "mochi").click();
  const fix = toFix(page, "mochi");
  const line = fix.getByRole("button", { name: /things to fix on this dashboard\./ });
  await expect(line).toContainText("3 things to fix on this dashboard.");
  await line.click();
  await expect(fix.getByRole("listitem")).toHaveText([
    'Leaderboard. "Best streak" is empty. mochi doesn\'t keep track of it yet.',
    'Leaderboard. The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.',
    WARNING,
  ]);

  await fix.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "Fix these on mochi's dashboard:");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('Leaderboard. "Best streak" is empty. mochi doesn\'t keep track of it yet.');
  await expect(sent).toContainText('Leaderboard. The "Natural 20s" column is empty. mochi doesn\'t keep track of it yet.');
  await expect(sent).toContainText(WARNING);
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

  // The problem itself is under "Details".
  const details = mochi.getByRole("button", { name: "Details", exact: true });
  await expect(details).toHaveAttribute("aria-expanded", "false");
  const problem = mochi.locator(`[id="${await details.getAttribute("aria-controls")}"]`);
  await expect(problem).toBeHidden();
  await details.click();
  await expect(details).toHaveAttribute("aria-expanded", "true");
  await expect(problem).toHaveText("Fix the draft before opening its preview");

  await mochi.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  const sent = mine(page, "The dashboard can't be shown. Fix this:");
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText("@mochi The dashboard can't be shown. Fix this: Fix the draft before opening its preview");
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
