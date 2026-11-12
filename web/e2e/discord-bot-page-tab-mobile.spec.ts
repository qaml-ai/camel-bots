import { expect, test, type Locator, type Page } from "@playwright/test";
import { inNewTab } from "./mock-discord";

/**
 * The owner's Dashboard tab and the dashboard at full size on a phone: one column, nothing scrolls sideways, and
 * everything to tap is at least 40 px tall.
 */

test.use({ viewport: { width: 375, height: 812 } });

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** Every one of them is tall enough for a thumb. Its laid-out height: a menu that is still opening is drawn smaller. */
async function tall(controls: Locator) {
  const all = await controls.all();
  expect(all.length).toBeGreaterThan(0);
  for (const control of all) expect(await control.evaluate(el => (el as HTMLElement).offsetHeight), await control.textContent() ?? "").toBeGreaterThanOrEqual(40);
}
const openTab = async (page: Page, bot: string, extra = "") => {
  await page.goto(`/bots/${bot}?mock=seeded&fast${extra}`);
  await page.getByRole("tab", { name: "Dashboard", exact: true }).tap();
  return page.getByRole("region", { name: "Dashboard", exact: true });
};

test("phone: the Dashboard tab's rows fit at 375 px, tags and all", async ({ page }) => {
  const region = await openTab(page, "bot_mochi", "&mockDraft=changed");
  await expect(region.getByRole("listitem")).toHaveCount(4);
  await expect(region.getByRole("listitem").filter({ hasText: "Game night" })).toContainText("Not live yet");
  expect(await fits(page)).toBe(true);
  await tall(region.getByRole("link"));
  await tall(region.getByRole("button"));
  // A row still opens its page, in a new tab as its arrow says.
  const tickets = await inNewTab(page, () => region.getByRole("listitem").filter({ hasText: "Tickets" }).getByRole("link").tap());
  await expect(tickets).toHaveURL(/\/bots\/bot_mochi\/dashboard\?page=tickets$/);
  await expect(tickets.getByText("Ban appeal")).toBeVisible();
  expect(await fits(tickets)).toBe(true);
});

test("phone: the start card and the Settings row of a bot with no page of its own", async ({ page }) => {
  const region = await openTab(page, "bot_quizzy");
  await expect(region.getByRole("heading", { name: "Add pages to quizzy's dashboard" })).toBeVisible();
  await expect(region.getByText("Made for you from quizzy's settings.")).toBeVisible();
  expect(await fits(page)).toBe(true);
  await tall(region.getByRole("button"));
  await tall(region.getByRole("link"));
});

test("phone: the leaderboard at full size fits at 375 px", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast");
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  // A table is a table on a phone too: its heading row shows, and the first column is pinned.
  await expect(page.getByRole("columnheader", { name: "Player" })).toBeVisible();
  await expect(page.locator('td.dash-pin[data-label="Player"]').first()).toBeVisible();
  const chart = page.getByRole("img", { name: "Points per day" });
  await expect(chart).toBeVisible();
  expect(await fits(page)).toBe(true);
  // The chart takes the container's width, not a fixed one.
  expect((await chart.boundingBox())!.width).toBeLessThanOrEqual(375);
});

test("phone: the preview's bar fits, and View as says who it is", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&preview=true&mockDraft=changed");
  // A phone's bar says just "Preview" beside the chip: the bot's name is in the frame's top bar right under it.
  await expect(page.getByRole("heading", { level: 1, name: /^Preview\s*Unpublished changes$/ })).toBeVisible();
  await expect(page.getByText("Preview of mochi's dashboard")).toBeHidden();
  await expect(page.getByRole("cell", { name: "@rowan" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  const bar = page.getByRole("banner").filter({ has: page.getByRole("button", { name: "Back to chat" }) });
  await tall(bar.getByRole("button"));
  // Back to chat, View as and Publish hold one row at this width, whoever is picked.
  const oneRow = async () => {
    await expect(bar.getByRole("button")).toHaveCount(3);
    // The different tops there are: one, once the row has settled.
    await expect.poll(async () => [...new Set(await bar.getByRole("button").evaluateAll(all => all.map(one => Math.round(one.getBoundingClientRect().top))))]).toHaveLength(1);
  };
  await oneRow();
  // The words "View as" give way to an eye, and the button's name still carries them and who.
  await bar.getByRole("button", { name: "View as you, the owner", exact: true }).tap();
  await tall(page.getByRole("menuitemradio"));
  await page.getByRole("menuitemradio", { name: "You, as a server admin" }).tap();
  await expect(bar.getByRole("button", { name: "View as a server admin", exact: true })).toContainText("Admin");
  await oneRow();
  await bar.getByRole("button", { name: "View as a server admin", exact: true }).tap();
  await page.getByRole("menuitemradio", { name: "Sam, a member" }).tap();
  await expect(bar.getByRole("button", { name: "View as Sam, a member", exact: true })).toBeVisible();
  await oneRow();
  const viewing = page.getByRole("status").filter({ hasText: "Viewing as" });
  await expect(viewing).toContainText("Viewing as Sam, a member. Pages Sam can't open are hidden.");
  await tall(viewing.getByRole("button", { name: "Back to you" }));
  expect(await fits(page)).toBe(true);
});

test("phone: the frame never scrolls: paging a list at the page's end keeps the top bar", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit4-parts&page=kit4-replies");
  await page.getByRole("tab", { name: /Reports/ }).tap();
  const log = page.locator(".dash-card").filter({ has: page.getByRole("heading", { name: "What it did" }) });
  await expect(log.locator("tbody tr").first()).toBeVisible();
  const main = page.locator(".dash-main");
  const top = () => main.evaluate(box => Math.round(box.getBoundingClientRect().top));
  const below = await top();
  expect(below).toBeGreaterThan(0);
  // Scrolled to the page's end, the list's top out of sight above: Next brings its top into view inside the page.
  await main.evaluate(box => { box.scrollTop = box.scrollHeight; });
  await log.getByRole("button", { name: "Next" }).tap();
  await expect(log.getByText("Page 2 of 5")).toBeVisible();
  await expect.poll(async () => {
    const at = await log.locator(".dash-listbox").evaluate(list => Math.round(list.getBoundingClientRect().top));
    return at >= below && at < below + 60;
  }).toBe(true);
  // The top bar stays where it was, with no black band under the frame.
  expect(await top()).toBe(below);
  expect(await page.locator(".dash-frame").evaluate(frame => frame.scrollTop)).toBe(0);
});
