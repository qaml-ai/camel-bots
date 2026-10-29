import { expect, test, type Page } from "@playwright/test";

/** The team's dashboard on a phone: every tab fits the width; wide tables scroll inside their cards, not the page. */

test.use({ viewport: { width: 375, height: 812 } });

const noSidewaysScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** A table's scrolling box: wider inside than out, and within the screen. */
const scrollsInside = (page: Page, name: string) =>
  page.getByRole("table", { name, exact: true }).evaluate((table) => {
    const box = table.parentElement!;
    const { right } = box.getBoundingClientRect();
    return box.scrollWidth > box.clientWidth && right <= window.innerWidth;
  });

test("phone: no sideways page scroll on any tab, charts fit, tables scroll in their own box", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=team");
  // The tabs share the width.
  for (const name of ["Growth", "Usage", "Money", "Support", "Health", "Triage"]) await expect(page.getByRole("tab", { name })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "90 days" }).click();
  await expect(page.getByRole("img", { name: /in 90 days$/ })).toBeVisible();
  // The activity card's switch and four ranges wrap under its title.
  await page.getByRole("region", { name: "Bot activity" }).getByText("Show events bots saw but didn't act on").click();
  await expect(page.getByRole("table", { name: /^Share of each sign-up week/ })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  for (const name of [/sign-ups per day/, /use per hour/, /Bots created per day/, /^Daily Active Builders,/, /^New, returning and lost bots,/, /^Sign-ups by country,/]) {
    const box = (await page.getByRole("img", { name }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  // A long note is cut to one line, More at its end within the screen; opened, it wraps inside its card.
  const active = page.getByRole("region", { name: "Daily Active Builders", exact: true });
  const more = (await active.getByRole("button", { name: "More" }).boundingBox())!;
  expect(more.x + more.width).toBeLessThanOrEqual(375);
  await active.getByRole("button", { name: "More" }).click();
  await expect(active.getByRole("button", { name: "Less" })).toHaveAttribute("aria-expanded", "true");
  expect(await noSidewaysScroll(page)).toBe(true);
  expect(await scrollsInside(page, "Share of each sign-up week who came back, by weeks since they signed up")).toBe(true);
  expect(await scrollsInside(page, "Share of each go-live week's bots used, by weeks since they went live")).toBe(true);
  // The Sources table scrolls in its own box too.
  await expect(page.getByRole("table", { name: "Sign-ups of the last 30 days by source" })).toBeVisible();
  expect(await scrollsInside(page, "Sign-ups of the last 30 days by source")).toBe(true);

  await page.getByRole("tab", { name: "Usage" }).click();
  await expect(page.getByRole("table", { name: "Bots", exact: true }).getByRole("row").nth(1)).toBeVisible();
  await page.getByRole("table", { name: "Top builders" }).getByRole("button", { expanded: false }).first().click();
  await expect(page.getByRole("table", { name: "Largest servers" })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  expect(await scrollsInside(page, "Top builders")).toBe(true);
  expect(await scrollsInside(page, "Bots")).toBe(true);
  // Own apps is left out of the row on a phone; the opened row lists them, each with its status.
  const builders = page.getByRole("table", { name: "Top builders" });
  await expect(builders.getByRole("columnheader", { name: "Own apps" })).toBeHidden();
  await builders.getByRole("row", { name: /tamsin/ }).getByRole("button", { expanded: false }).click();
  const apps = builders.getByRole("paragraph").filter({ hasText: "Own Discord apps:" });
  await expect(apps).toContainText("Tamsin's Helper");
  await expect(apps.getByText("Needs a new token")).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  // A table's first column stays put while it scrolls.
  const bots = page.getByRole("table", { name: "Bots", exact: true });
  await bots.evaluate((table) => table.parentElement!.scrollBy(400, 0));
  const scrolled = await bots.evaluate((table) => table.parentElement!.scrollLeft);
  expect(scrolled).toBeGreaterThan(0);
  const box = (await bots.evaluate((table) => table.parentElement!.getBoundingClientRect().left));
  const first = (await bots.getByRole("columnheader", { name: "Bot", exact: true }).boundingBox())!;
  expect(Math.abs(first.x - box)).toBeLessThan(2);

  // Money: the figures two by two, every chart within the screen.
  await page.getByRole("tab", { name: "Money" }).click();
  await expect(page.getByRole("region", { name: "Money figures" })).toBeVisible();
  for (const name of [/^Sales per day/, /^Buyers per day/, /^camelBot Plus per day/, /^Paid AI per day/, /^AI bill per day/, /^Credits held, by day/]) {
    const box = (await page.getByRole("img", { name }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  expect(await noSidewaysScroll(page)).toBe(true);

  // Support: the figures two by two, its tables in their own box, its chart within the screen.
  await page.getByRole("tab", { name: "Support" }).click();
  await expect(page.getByRole("table", { name: "People who got stuck" }).getByRole("row").nth(1)).toBeVisible();
  await expect(page.getByRole("table", { name: "Needs a look" })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);
  expect(await scrollsInside(page, "People who got stuck")).toBe(true);
  expect(await scrollsInside(page, "Needs a look")).toBe(true);
  const blockers = (await page.getByRole("img", { name: /^What blocked builders per day/ }).boundingBox())!;
  expect(blockers.x + blockers.width).toBeLessThanOrEqual(375);
  await page.getByText("1 bot the AI wouldn't read").click();
  await expect(page.getByRole("list", { name: "Bots the AI wouldn't read" })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBe(true);

  await page.getByRole("tab", { name: "Health" }).click();
  await expect(page.getByRole("region", { name: "Watcher findings" }).getByRole("listitem").first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Bot profiler" }).getByRole("meter")).toBeVisible();
  // Spend: its chart fits, its tables scroll in their own box.
  const spend = page.getByRole("img", { name: /^AI spend per day/ });
  await spend.scrollIntoViewIfNeeded();
  const chart = (await spend.boundingBox())!;
  expect(chart.x + chart.width).toBeLessThanOrEqual(375);
  await expect(page.getByRole("table", { name: "Top spenders" }).getByRole("row").nth(1)).toBeVisible();
  expect(await scrollsInside(page, "Top spenders")).toBe(true);
  expect(await noSidewaysScroll(page)).toBe(true);

  // Triage: its tables in their own box, a row opened within the screen.
  await page.getByRole("tab", { name: "Triage" }).click();
  const filed = page.getByRole("table", { name: "Problems with an issue" });
  await filed.getByRole("row", { name: /Bot events failing/ }).getByRole("button", { expanded: false }).click();
  await expect(filed.getByRole("heading", { name: "What is wrong" })).toBeVisible();
  expect(await scrollsInside(page, "Problems with an issue")).toBe(true);
  expect(await noSidewaysScroll(page)).toBe(true);
  const body = (await filed.getByRole("heading", { name: "What is wrong" }).boundingBox())!;
  expect(body.x + body.width).toBeLessThanOrEqual(390);
});
