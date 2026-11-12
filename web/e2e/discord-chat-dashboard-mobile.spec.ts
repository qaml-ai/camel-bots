import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The preview window's Dashboard side on a phone: the window is over the chat, its two sides are bigger to tap, and a
 * button that talks to camel-builder gives the screen back to the chat.
 */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
/** The preview window, which is named for the side it shows. */
const panel = (page: Page, bot: string) => page.getByRole("region", { name: new RegExp(`^${bot}'s (test channel|dashboard)$`) });
const sides = (page: Page, bot: string) => panel(page, bot).getByRole("navigation", { name: "Preview" });
/**
 * Nothing scrolls sideways: not the page and, as the phone's preview window lies over the page and never widens it,
 * nothing in the window (`inside`) either. A dashboard's row of pages, its tabs and a table too wide for its card are
 * the ones meant to.
 */
const noSideScroll = async (page: Page, inside?: Locator) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  if (!inside) return;
  expect(await inside.evaluate(root => [root, ...root.querySelectorAll("*")]
    .filter(node => node === root || node.matches(".dash-main") || /auto|scroll/.test(getComputedStyle(node).overflowX))
    .filter(node => !node.closest(".dash-pages-row, .dash-tabs-list, .dash-table-wrap") && node.scrollWidth > node.clientWidth + 1)
    .map(node => `${node.tagName.toLowerCase()}.${node.getAttribute("class") ?? ""}`))).toEqual([]);
};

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

test("phone: the preview window's two sides, the dashboard's things to fix, and back to the chat to ask", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&pagesDraft=gaps");
  await expect(box(page)).toBeVisible();
  await box(page).tap();
  await box(page).fill("@mochi ");
  await page.getByRole("button", { name: "Try mochi in its test channel" }).tap();
  const mochi = panel(page, "mochi");
  await expect(mochi).toBeVisible();

  // The row with the two sides is 48 tall; each side is a 32px pill in a 40px tap area.
  const channel = sides(page, "mochi").getByRole("button", { name: "try-mochi" });
  const dashboard = sides(page, "mochi").getByRole("button", { name: /^Dashboard/ });
  expect((await sides(page, "mochi").locator("xpath=..").boundingBox())!.height).toBe(48);
  for (const side of [channel, dashboard]) {
    expect((await side.boundingBox())!.height).toBe(40);
    expect((await side.locator(":scope > span").boundingBox())!.height).toBe(32);
  }
  await expect(channel).toHaveAttribute("aria-current", "page");
  await noSideScroll(page, mochi);

  await dashboard.tap();
  await expect(dashboard).toHaveAttribute("aria-current", "page");
  await expect(mochi.getByText("Test data. Only you see this.")).toBeVisible();
  await expect(mochi.getByRole("cell", { name: "@rowan" })).toBeVisible();
  await expect(mochi.getByRole("button", { name: "Add a page" })).toBeVisible();
  // "Open full size" is for a wider screen: the window is already the whole screen here.
  await expect(mochi.getByRole("link", { name: "Open full size" })).toBeHidden();
  // View as is the row's last thing: on the screen, clear of the two sides, and as tall to tap as they are.
  const viewAs = mochi.getByRole("button", { name: "View as you, the owner", exact: true });
  const viewBox = (await viewAs.boundingBox())!, dashBox = (await dashboard.boundingBox())!;
  expect(viewBox.x).toBeGreaterThanOrEqual(dashBox.x + dashBox.width);
  expect(viewBox.x + viewBox.width).toBeLessThanOrEqual(390);
  expect(viewBox.height).toBeGreaterThanOrEqual(40);

  // Things to fix: the line, with its button under it where the two don't fit side by side.
  const fix = mochi.getByRole("region", { name: "Things to fix" });
  const line = fix.getByRole("button", { name: /things to fix on this dashboard\./ });
  await expect(line).toContainText("3 things to fix on this dashboard.");
  const ask = fix.getByRole("button", { name: "Ask camel-builder to fix" });
  const lineBox = (await line.boundingBox())!, askBox = (await ask.boundingBox())!;
  expect(askBox.y).toBeGreaterThanOrEqual(lineBox.y + lineBox.height);
  expect(askBox.x + askBox.width).toBeLessThanOrEqual(390);
  // The sentence itself is whole, on its one line: neither cut short nor wrapped.
  expect(await line.getByText("3 things to fix on this dashboard.").evaluate(el => {
    const words = document.createRange();
    words.selectNodeContents(el);
    return el.scrollWidth <= el.clientWidth && getComputedStyle(el).textOverflow !== "ellipsis" && words.getClientRects().length === 1;
  })).toBe(true);
  await noSideScroll(page, mochi);
  await line.tap();
  await expect(fix.getByRole("listitem")).toHaveCount(3);
  await noSideScroll(page, mochi);

  // "Add a page" starts the message in camel-builder's box, so the chat comes back.
  await mochi.getByRole("button", { name: "Add a page" }).tap();
  await expect(mochi).toBeHidden();
  await expect(box(page)).toHaveValue("@mochi Add a page to mochi's dashboard that ");
  await expect(box(page)).toBeFocused();

  // The window opens again on the side it was left on.
  await page.getByRole("button", { name: "Try mochi in its test channel" }).tap();
  await expect(dashboard).toHaveAttribute("aria-current", "page");
  await expect(line).toContainText("3 things to fix on this dashboard.");

  // Asking camel-builder to fix them sends the message, and the chat comes back to show it.
  await ask.tap();
  await expect(mochi).toBeHidden();
  await expect(page.getByRole("article", { name: "Rowan" }).filter({ hasText: "Fix these on mochi's dashboard:" })).toHaveCount(1);
  await noSideScroll(page);
});

test("phone: with unsaved settings the pencil waits for Save or Reset, since it gives the screen back to the chat", async ({ page }) => {
  await watchBar(page);
  await page.goto("/?mock=seeded&fast");
  await expect(box(page)).toBeVisible();
  await box(page).tap();
  await box(page).fill("@mochi ");
  await page.getByRole("button", { name: "Try mochi in its test channel" }).tap();
  const mochi = panel(page, "mochi");
  await sides(page, "mochi").getByRole("button", { name: /^Dashboard/ }).tap();
  await mochi.getByRole("tab", { name: "Manage" }).tap();
  const enabled = mochi.getByRole("switch").first();
  const was = await enabled.isChecked();
  await enabled.tap();
  const bar = mochi.locator(".dash-save-box");
  await expect(bar).toBeVisible();

  // The press does not happen: the window stays over the chat with the change in it, and the bar asks for attention.
  const pencil = mochi.getByRole("button", { name: "Ask camel-builder to change mochi" });
  await pencil.tap();
  await expect(mochi.getByRole("alert").filter({ hasText: "Save or reset your changes first." })).toHaveCount(1);
  expect(await asks(page)).toEqual([true]);
  await expect(mochi).toBeVisible();
  await expect(enabled).toBeChecked({ checked: !was });

  // After Reset the same press goes back to the chat, with the bot's name in the box.
  await mochi.getByRole("button", { name: "Reset", exact: true }).tap();
  await expect(bar).toHaveCount(0);
  await pencil.tap();
  await expect(mochi).toBeHidden();
  await expect(box(page)).toHaveValue("@mochi");
  await expect(box(page)).toBeFocused();
});

test("phone: a new bot's start card fits, and so does a dashboard that can't be shown", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(box(page)).toBeVisible();
  await page.getByRole("button", { name: "Try penny in its test channel" }).tap();
  const penny = panel(page, "penny");
  await sides(page, "penny").getByRole("button", { name: /^Dashboard/ }).tap();
  const card = penny.getByRole("region", { name: "Add pages" });
  await expect(card.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  for (const name of ["Suggest some pages", "Something else"]) {
    const button = (await card.getByRole("button", { name }).boundingBox())!;
    expect(button.x + button.width).toBeLessThanOrEqual(390);
  }
  await noSideScroll(page, penny);

  // A draft with a problem.
  await page.goto("/?mock=seeded&fast&pagesDraft=broken");
  await expect(box(page)).toBeVisible();
  await box(page).tap();
  await box(page).fill("@mochi ");
  await page.getByRole("button", { name: "Try mochi in its test channel" }).tap();
  const mochi = panel(page, "mochi");
  await sides(page, "mochi").getByRole("button", { name: /^Dashboard/ }).tap();
  await expect(mochi.getByRole("heading", { name: "Can't show the dashboard yet." })).toBeVisible();
  // The check has no words for this problem, so there are no details to open: the card's own words stand.
  await expect(mochi.getByRole("button", { name: "Details", exact: true })).toHaveCount(0);
  await noSideScroll(page, mochi);
});
