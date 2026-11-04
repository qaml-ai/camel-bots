import { expect, test, type Page } from "@playwright/test";

/**
 * The team's dashboard (/ops): six tabs, each in the address. The team sees the figures; anyone else sees no data;
 * signed out, a way to sign in.
 */

const TEAM = "/ops?mock=seeded&fast&mockOps=team";
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

// Separate dashboard flows have independent pages and deadlines; all assertions from the original long tour stay.
test("Growth: headline figures and their definitions", async ({ page }) => {
  await page.goto(TEAM);
  await expect(page.getByRole("heading", { level: 1, name: "camelBots ops" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Growth" })).toHaveAttribute("aria-selected", "true");
  // The mock's 18 outside accounts; the team's two aren't counted.
  await expect(page.getByText(/^18 outside people have signed up;/)).toBeVisible();
  const figures = page.getByRole("region", { name: "Headline figures, outside users" });
  for (const label of ["Sign-ups", "Built a bot", "Published a bot", "Active builders, 7 days", "Bots used, 7 days", "People reached, 7 days (added up)"]) {
    await expect(figures.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(figures.getByText(/^\d[\d,]* new, last 7 full days$/)).toBeVisible();
  await expect(figures.getByText("vs the 7 days before").first()).toBeVisible();
  // Each figure's definition, without a hover.
  await page.getByText("What these figures mean").click();
  await expect(page.getByRole("definition").filter({ hasText: /someone two builders' bots reached counts twice/ })).toBeVisible();
  // The mock is days after acted was first recorded: usage can't be compared with the week before yet, and says so.
  await expect(figures.getByText("Can't compare with the 7 days before yet")).toHaveCount(2);
  await expect(page.getByText(/^This week's usage leaves out [\d,]+ older events/)).toBeVisible();

});

test("Growth: daily trends, sources and countries", async ({ page }) => {
  await page.goto(TEAM);
  // Day by day: 30 days, or 7 or 90, for every trend; sign-ups by source in plain words; a tooltip; a table view.
  const signups = card(page, "Sign-ups, by where they came from");
  await expect(signups.getByRole("img", { name: /in 30 days$/ })).toBeVisible();
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "90 days" }).click();
  await expect(signups.getByRole("img", { name: /in 90 days$/ })).toBeVisible();
  await expect(card(page, "Versions published").getByRole("img", { name: /the last 90 days$/ })).toBeVisible();
  await signups.getByRole("img").hover({ position: { x: 300, y: 100 } });
  await expect(signups.getByRole("tooltip")).toContainText("Discord page");
  await signups.getByText("Table view").click();
  await expect(signups.getByRole("columnheader", { name: "Total" })).toBeVisible();
  // The table view has a column for each source folded into "Other" in the chart, by where on camelai.com it was.
  await expect(signups.getByRole("columnheader", { name: "Pricing page" })).toBeVisible();
  for (const title of ["Bots created", "Bots that went live", "Messages to camel-builder", "People reached"]) await expect(card(page, title)).toBeVisible();
  // What sign-ups' servers said, by where they came from: the shares are of the known ones (the mock's last 7 days).
  const places = card(page, "Were they in Discord already?");
  await expect(places.getByRole("columnheader")).toHaveText(["Came from", "Sign-ups", "Known", "Manage a server", "In a server with a camel bot"]);
  await expect(places.getByRole("row", { name: /^Direct / }).getByRole("cell").nth(4)).toHaveText(/^\d+ \(\d+%\)$/);
  await expect(places.getByRole("row", { name: /^Discord page / })).toBeVisible();
  // "Other" lists the sources it adds up under it.
  await expect(places.getByRole("row", { name: /^Other / })).toBeVisible();
  await expect(places.getByRole("row", { name: /^Pricing page / })).toBeVisible();
  // Sign-ups by country: a map whose label names the most, the countries by name with how many, and those not recorded;
  // a source picked, both show only its sign-ups. A country's tooltip on hover; from the keyboard, the arrow keys step
  // through the countries, most first.
  const byCountry = card(page, "Sign-ups by country");
  const map = byCountry.getByRole("img", { name: /^Sign-ups by country/ });
  await expect(map).toHaveAccessibleName(/^Sign-ups by country, the last 90 days: \D+ \d+, /);
  const listed = byCountry.getByRole("list", { name: "Countries, most sign-ups first" });
  await expect(listed).toContainText(/United States \d+/);
  await expect(listed).toContainText("Russia");
  await expect(byCountry.getByText("Not recorded", { exact: true })).toBeVisible();
  await expect(byCountry.getByText(/^We know the country of \d+ of the \d+ sign-ups in these 90 days\.$/)).toBeVisible();
  await byCountry.getByRole("group", { name: "Sign-ups from" }).getByRole("button", { name: "ChatGPT" }).click();
  await expect(map).toHaveAccessibleName(/^Sign-ups by country from "ChatGPT", the last 90 days: /);
  await expect(listed).toContainText(/India \d+/);
  await expect(listed).not.toContainText("Russia");
  await expect(byCountry.getByText(/^We know the country of \d+ of the \d+ sign-ups from "ChatGPT" in these 90 days\.$/)).toBeVisible();
  await map.locator('[data-code="IN"]').hover();
  await expect(byCountry.getByRole("tooltip")).toHaveText(/^IndiaSign-ups\d+$/);
  await page.mouse.move(0, 0);
  await expect(byCountry.getByRole("tooltip")).toHaveCount(0);
  await byCountry.getByRole("button", { name: "More" }).focus();
  await page.keyboard.press("Tab");
  await expect(map).toBeFocused();
  const [first, second] = (await listed.getByRole("listitem").allTextContents()).map((text) => text.replace(/ [\d,]+$/, ""));
  await expect(byCountry.getByRole("tooltip")).toContainText(first);
  await page.keyboard.press("ArrowRight");
  await expect(byCountry.getByRole("tooltip")).toContainText(second);
  await byCountry.getByRole("group", { name: "Sign-ups from" }).getByRole("button", { name: "Discord page" }).click();
  await expect(listed).toContainText(/United States \d+/);
  await expect(listed).not.toContainText("India");
  // Where they signed in from and their Discord's language, by name, per source and for all; the ones from before these
  // were recorded (the mock's last 5 days have them) say so.
  const where = card(page, "Where sign-ups are from");
  await expect(where.getByRole("columnheader")).toHaveText(["Came from", "Sign-ups", "Countries", "Languages"]);
  await expect(where.getByRole("row", { name: /^Discord page / })).toContainText(/United States \d+,/);
  await expect(where.getByRole("row", { name: /^Discord page / })).toContainText(/American English \d+,/);
  await expect(where.getByRole("row", { name: /^All / })).toContainText(/Not recorded \d+/);
  await expect(where.getByRole("row", { name: /^Pricing page / })).toBeVisible();
  // ChatGPT and Codex are their own series in the chart, and each source's 7 or 30 days in the Sources card.
  for (const name of ["ChatGPT", "Codex"]) await expect(signups.getByRole("list", { name: "Legend" })).toContainText(name);
  const sources = card(page, "Sources");
  const month = sources.getByRole("table", { name: "Sign-ups of the last 30 days by source" });
  await expect(month.getByRole("columnheader")).toHaveText(["Source", "Sign-ups", "Share", "Got a bot live", "Median to first live bot", "Active 2+ days"]);
  await expect(month.getByRole("row", { name: /^ChatGPT / }).getByRole("cell").nth(2)).toHaveText(/^\d+%$/);
  await expect(month.getByRole("row", { name: /^All / }).getByRole("cell").nth(2)).toHaveText("100%");
  await sources.getByRole("group", { name: "Sources window" }).getByRole("button", { name: "7 days" }).click();
  await expect(sources.getByRole("table", { name: "Sign-ups of the last 7 days by source" })).toBeVisible();

});

test("Growth: active builders and bots, turnover and chart notes", async ({ page }) => {
  await page.goto(TEAM);
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "90 days" }).click();
  // Who is active: that day as columns, the last 7 days and the last 30 as lines over them, how sticky as the figure;
  // beside each, the 7 days' new, back after a gap and returning, and the lost below zero.
  for (const [active, turnover, who] of [["Daily Active Builders", "New, returning and lost builders", "builders"], ["Daily Active Bots", "New, returning and lost bots", "bots"]]) {
    const lines = card(page, active), moves = card(page, turnover);
    await expect(lines.getByText(new RegExp(`^\\d+%of the last 30 days' ${who} (show up|are used) on a typical day$`))).toBeVisible();
    // The legend's keys: a square for the columns, a stroke for each line.
    const keys = lines.getByRole("list", { name: "Legend" }).getByRole("listitem");
    await expect(keys).toHaveText(["That day", "Last 7 days", "Last 30 days"]);
    for (const [index, height] of ["10px", "2px", "2px"].entries()) await expect(keys.nth(index).locator("span")).toHaveCSS("height", height);
    // A column for each day with anyone active (the bars' blue), and two lines, each dashed for today.
    await expect(lines.getByRole("img").locator('path[fill="var(--chart-1)"]')).not.toHaveCount(0);
    await expect(lines.getByRole("img").locator("path[stroke-dasharray]")).toHaveCount(2);
    await expect(lines.getByRole("img", { name: new RegExp(`^${active}, the last 90 days\\. \\w+ \\d+: [\\d,]+ that day, [\\d,]+ in the last 7 days, [\\d,]+ in the last 30 days$`) })).toBeVisible();
    for (const name of ["New", "Back after a gap", "Returning", "Lost"]) await expect(moves.getByRole("list", { name: "Legend" })).toContainText(name);
    await expect(moves.getByRole("img", { name: new RegExp(`^${turnover}, the last 90 days\\. The 7 days up to \\w+ \\d+: [\\d,]+ ${who}, [\\d,]+ new, [\\d,]+ back after a gap, [\\d,]+ returning, and [\\d,]+ lost$`) })).toBeVisible();
    // Each pair on one row, their charts at the same height.
    const [left, right] = [(await lines.getByRole("img").boundingBox())!, (await moves.getByRole("img").boundingBox())!];
    expect([right.x > left.x + left.width, Math.abs(right.y - left.y) < 1]).toEqual([true, true]);
  }
  await expect(card(page, "Daily Active Bots").getByText(/only commands and buttons count/)).toBeVisible();
  // A day's column and two lines in the tooltip, wherever the pointer is over the plot; a day's split, its 7 days and
  // the change.
  const builders = card(page, "Daily Active Builders");
  await builders.getByRole("img").hover({ position: { x: 300, y: 20 } });
  await expect(builders.getByRole("tooltip")).toContainText(/That day[\d,]+Last 7 days[\d,]+Last 30 days[\d,]+$/);
  await card(page, "New, returning and lost builders").getByRole("img").hover({ position: { x: 300, y: 100 } });
  await expect(card(page, "New, returning and lost builders").getByRole("tooltip")).toContainText(/Lost\d+Last 7 days[\d,]+vs the 7 days before[+−±]\d+/);
  await builders.getByText("Table view").click();
  await expect(builders.getByRole("columnheader", { name: "Last 30 days" })).toBeVisible();

  // A long note is cut to one line, More after it; More shows it whole and reads Less. Screen readers get it whole
  // either way. Opened, it moves both charts of its pair down together, nothing on top of it.
  const note = builders.getByText(/^People who messaged camel-builder\./);
  const more = builders.getByRole("button", { name: "More" });
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(note).toHaveAttribute("id", (await more.getAttribute("aria-controls"))!);
  await expect(note).toHaveText(/The dashed end is today, still going\.$/);
  const line = (await note.boundingBox())!.height;
  expect(line).toBeLessThan(20);
  await more.click();
  const less = builders.getByRole("button", { name: "Less" });
  await expect(less).toHaveAttribute("aria-expanded", "true");
  const whole = (await note.boundingBox())!;
  expect(whole.height).toBeGreaterThan(line * 2);
  const [left, right] = [(await builders.getByRole("img").boundingBox())!, (await card(page, "New, returning and lost builders").getByRole("img").boundingBox())!];
  expect(Math.abs(right.y - left.y)).toBeLessThan(1);
  expect((await builders.getByRole("list", { name: "Legend" }).boundingBox())!.y).toBeGreaterThanOrEqual(whole.y + whole.height);
  await less.click();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  expect((await note.boundingBox())!.height).toBeCloseTo(line, 0);
  // A note that fits its line shows whole, with no button.
  const created = card(page, "Bots created");
  await expect(created.getByText("New bots each day, drafts included.")).toBeVisible();
  await expect(created.getByRole("button", { name: /^(More|Less)$/ })).toHaveCount(0);

});

test("Growth: bot activity, the funnel and retention", async ({ page }) => {
  await page.goto(TEAM);
  // Bot activity, as before: 7 days of hourly columns of times used, quiet work and AI work their own layers; what bots
  // saw but didn't act on, on a switch; days past a week.
  const activity = card(page, "Bot activity");
  await expect(activity.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(activity.getByRole("img", { name: /per hour: [\d,]+ times used, [\d,]+ failed$/ })).toBeVisible();
  const legend = activity.getByRole("list", { name: "Legend" });
  for (const layer of ["Commands and buttons", "Responded to messages", "Worked quietly", "AI working", "Failed"]) await expect(legend).toContainText(layer);
  await activity.getByRole("button", { name: "More" }).click();
  await expect(activity.getByText(/worked quietly \(saved data, called an outside service or used AI without posting\)/)).toBeVisible();
  await activity.getByText("Show events bots saw but didn't act on").click();
  await expect(activity.getByRole("img", { name: /failed, [\d,]+ saw but didn't act$/ })).toBeVisible();
  await activity.getByRole("button", { name: "90 days" }).click();
  await expect(activity.getByRole("img", { name: /per day: .* saw but didn't act$/ })).toBeVisible();
  await expect(activity.getByText(/older events aren't shown/)).toBeVisible();

  // The funnel, the biggest drop marked, and how long people take to get a bot live.
  const funnel = card(page, "Where people drop off").getByRole("list", { name: "Outside users at each step" });
  await expect(funnel.getByRole("listitem")).toHaveCount(4);
  await expect(funnel.getByText("biggest drop")).toHaveCount(1);
  await expect(page.getByText(/^Half of the 15 people who ever published got their first bot live faster than this/)).toBeVisible();

  // Who comes back: a row per sign-up week, a column per week since, the weeks still going marked.
  const cohorts = card(page, "Do builders come back?").getByRole("table");
  await expect(cohorts.getByRole("columnheader", { name: "1 week later" })).toBeVisible();
  await expect(cohorts.getByRole("rowheader").first()).toHaveText(/^Week of /);
  await expect(card(page, "Do builders come back?").getByText("Still going. That week isn't over for everyone yet.")).toBeVisible();

  // Which bots stay in use: a row per go-live week, from their first week (not all used), minimums marked.
  const bots = card(page, "Do bots stay in use?");
  const grid = bots.getByRole("table", { name: "Share of each go-live week's bots used, by weeks since they went live" });
  await expect(grid.getByRole("columnheader", { name: "First week" })).toBeVisible();
  await expect(grid.getByRole("columnheader", { name: "1 week later" })).toBeVisible();
  await expect(grid.getByRole("cell", { name: /, first week: (at least )?\d+ of \d+ were used/ }).first()).toBeVisible();
  await expect(bots.getByText(/^≥ means a minimum\. On some of these days only commands and buttons counted\.$/)).toBeVisible();
  await bots.getByRole("button", { name: "More" }).click();
  await expect(bots.getByText(/Bots deleted before Oct 20 aren't recorded/)).toBeVisible();
});

test("Money: sales and what we keep, buyers, camelBot Plus, paid AI against its cost, the bill, credits held, the line's bots, refunds and the funnel", async ({ page }) => {
  await page.goto(`${TEAM}&tab=money`);
  await expect(page.getByRole("tab", { name: "Money" })).toHaveAttribute("aria-selected", "true");
  const figures = page.getByRole("region", { name: "Money figures" });
  for (const label of ["Sales", "Buyers", "camelBot Plus", "Left after AI", "Credits not spent yet", "Refunds"]) await expect(figures.getByText(label, { exact: true })).toBeVisible();
  await expect(figures.getByText(/ kept, less \$[\d,.]+ of AI\. Invites gave [\d,]+ credits\.$/)).toBeVisible();
  await expect(figures.getByText(/kept after Discord's cut and refunds\.$/)).toBeVisible();
  // Sales by product, refunds below zero; every chart has its table.
  const sales = card(page, "Sales per day");
  for (const name of ["500 credits", "1,050 credits", "2,650 credits", "camelBot Plus", "Refunded"]) await expect(sales.getByRole("list", { name: "Legend" }).getByText(name, { exact: true })).toBeVisible();
  await expect(sales.getByRole("img", { name: /^Sales per day: \$[\d,.]+ in 30 days, \$[\d,.]+ kept$/ })).toBeVisible();
  await sales.getByText("Table view").click();
  await expect(sales.getByRole("columnheader", { name: "camelBot Plus" })).toBeVisible();
  await expect(card(page, "Who pays for the AI bill").getByText(/paid with credits$/)).toBeVisible();
  await expect(card(page, "Sales kept and AI paid with credits").getByText(/left after AI in 30 days$/)).toBeVisible();
  await expect(card(page, "Credits people hold").getByRole("img", { name: /^Credits held, by day/ })).toBeVisible();
  await expect(card(page, 'Bots without "Made with camelAI"').getByText("Paid with credits")).toBeVisible();
  await expect(card(page, "Refunds").getByText("Credits taken back")).toBeVisible();
  const funnel = card(page, "From running out of free AI to buying");
  await expect(funnel.getByRole("list", { name: "From running out of free AI to buying" }).getByRole("listitem")).toHaveCount(2);
  await expect(funnel.getByText(/^Discord tells us only about purchases, so we can't see who opens the store/)).toBeVisible();
  await expect(page.getByText(/test and team purchases in these days aren't counted\.$/)).toHaveCount(0);
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "90 days" }).click();
  await expect(sales.getByRole("img", { name: /in 90 days, / })).toBeVisible();
  await expect(page.getByText("4 test and team purchases in these days aren't counted.")).toBeVisible();

  // Before paid credits launch: nothing sold, no balances read; every card says so, the AI bill still shows.
  await page.goto("/ops?mock=seeded&fast&mockOps=unsold&tab=money");
  await expect(page.getByText("No sales yet. Everything here starts with the first purchase once paid credits launch.")).toBeVisible();
  for (const name of ["Sales per day", "Buyers per day", "camelBot Plus per day", "Refunds"]) await expect(card(page, name).getByText("No sales yet.")).toBeVisible();
  await expect(card(page, "Who pays for the AI bill").getByRole("img", { name: /^AI bill per day/ })).toBeVisible();
  await expect(card(page, "From running out of free AI to buying").getByText("Nobody ran out of free AI in the last 14 days.")).toBeVisible();
  // Growth's glance: the bill alone, and no sales yet.
  await page.getByRole("tab", { name: "Growth" }).click();
  await expect(card(page, "Sales and the AI bill").getByText("No sales yet")).toBeVisible();
  await expect(card(page, "Sales and the AI bill").getByRole("img", { name: /^Sales kept and the AI bill per day, the last 30 days/ })).toBeVisible();
});

test("the tabs are in the address: Growth by default, Usage and Health linked, the arrow keys move between them", async ({ page }) => {
  await page.goto(TEAM);
  await expect(page).toHaveTitle("Ops · Camel");
  await page.getByRole("tab", { name: "Usage" }).click();
  await expect(page).toHaveURL(/[?&]tab=usage/);
  await expect(page).toHaveURL(/mockOps=team/);
  await expect(card(page, "Top builders")).toBeVisible();
  await expect(card(page, "Bot activity")).toHaveCount(0);
  // Its link opens it, and so does a reload.
  await page.reload();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await page.goto(`${TEAM}&tab=health`);
  await expect(page.getByRole("tab", { name: "Health" })).toHaveAttribute("aria-selected", "true");
  await expect(card(page, "Watcher findings")).toBeVisible();
  // Growth has no tab= of its own; anything else is Growth.
  await page.getByRole("tab", { name: "Growth" }).click();
  await expect(page).not.toHaveURL(/tab=/);
  // A tab's choices are as they were left; a tab picked low on the page starts at its top, under the bar.
  await page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "7 days" }).click();
  await page.getByRole("tab", { name: "Usage" }).click();
  await page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" }).fill("juno");
  await card(page, "Largest servers").scrollIntoViewIfNeeded();
  await page.getByRole("tab", { name: "Growth" }).click();
  await expect(page.getByRole("group", { name: "Days shown" }).getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  expect(await page.evaluate(() => window.scrollY)).toBeLessThan(400);
  await page.getByRole("tab", { name: "Usage" }).click();
  await expect(page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" })).toHaveValue("juno");
  await page.goto(`${TEAM}&tab=nonsense`);
  await expect(page.getByRole("tab", { name: "Growth" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("tab", { name: "Growth" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tab", { name: "Usage" })).toBeFocused();
  await expect(page).toHaveURL(/tab=usage/);
});

test("a tab clicked is a step in the history: Back returns to the tab before, Forward comes back", async ({ page }) => {
  await page.goto(TEAM);
  await page.getByRole("tab", { name: "Usage" }).click();
  await expect(page).toHaveURL(/tab=usage/);
  await page.getByRole("tab", { name: "Health" }).click();
  await expect(page).toHaveURL(/tab=health/);
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Growth" })).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await expect(card(page, "Top builders")).toBeVisible();
});

test("the header's apps needing a new token open Top builders, found by their status", async ({ page }) => {
  await page.goto(TEAM);
  await page.getByRole("button", { name: "2 of 4 own Discord apps need a new token." }).click();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" })).toHaveValue("needs a new token");
  const people = page.getByRole("table", { name: "Top builders" });
  await expect(people.getByRole("row")).toHaveCount(3);
  await expect(people).toContainText("Tamsin's Helper");
  await expect(people).toContainText("Nico Mod");
  // The same people for the words in any order.
  await page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" }).fill("needs token");
  await expect(people.getByRole("row")).toHaveCount(3);
});

test("a tool the server doesn't have yet (404) says it shows once the server is updated, never that it failed", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=old");
  const cohorts = card(page, "Do builders come back?");
  await expect(cohorts.getByText(/^Shows once the server is updated/)).toBeVisible();
  await expect(cohorts.getByRole("alert")).toHaveCount(0);
  await expect(card(page, "Bots created").getByRole("img")).toBeVisible();
  // Without actives, the Daily Active cards fall back to that day's columns from daily; their pairs and the bots' grid wait.
  for (const title of ["Daily Active Builders", "Daily Active Bots"]) {
    await expect(card(page, title).getByRole("img", { name: new RegExp(`^${title}, the last 30 days$`) })).toBeVisible();
    await expect(card(page, title).getByText("a day on average")).toBeVisible();
  }
  for (const title of ["New, returning and lost builders", "New, returning and lost bots", "Do bots stay in use?"]) {
    await expect(card(page, title).getByText(/^Shows once the server is updated/)).toBeVisible();
    await expect(card(page, title).getByRole("alert")).toHaveCount(0);
  }
});

test("Usage: Top builders with search, the team switch, sorting and each person's bots; what bots do picks the bots table's kind", async ({ page }) => {
  await page.goto(`${TEAM}&tab=usage`);
  const people = page.getByRole("table", { name: "Top builders" });
  await expect(people.getByRole("row")).toHaveCount(19);
  // Each person's own Discord apps, their status in words: a new token needed in red.
  await expect(people.getByRole("columnheader", { name: "Own apps" })).toBeVisible();
  await expect(people.getByRole("row", { name: /tamsin/ })).toContainText("Tamsin's Helper");
  await expect(people.getByRole("row", { name: /tamsin/ }).getByText("Needs a new token")).toHaveClass(/text-dc-red-text/);
  await expect(people.getByRole("row", { name: /pixelfox/ }).getByText("Working")).toBeVisible();
  await page.getByText("Show team accounts").click();
  await expect(people.getByRole("row")).toHaveCount(21);
  await expect(people.getByRole("row", { name: /Rowan team/ })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" }).fill("trivia");
  await expect(people.getByRole("row")).not.toHaveCount(21);
  await page.getByRole("searchbox", { name: "Search people, bots, apps or where they came from" }).fill("");
  const versions = people.getByRole("columnheader", { name: "Versions published" });
  await versions.getByRole("button").click();
  await expect(versions).toHaveAttribute("aria-sort", "descending");
  await expect(people.getByRole("columnheader", { name: /^Messages to camel.builder last 7 days$/ })).toHaveAttribute("aria-sort", "none");
  // A person opens to their bots: what each does, in a line; again, it closes.
  await people.getByRole("button", { name: "marlowe", expanded: false }).click();
  await expect(page.getByRole("table", { name: "marlowe's bots" })).toBeVisible();
  await expect(page.getByRole("table", { name: "marlowe's bots" }).getByRole("columnheader", { name: "What it does" })).toBeVisible();
  await people.getByRole("button", { name: "marlowe", expanded: true }).click();
  await expect(page.getByRole("table", { name: "marlowe's bots" })).toHaveCount(0);

  // What bots do: a bar picks the bots table's kind (again: all); its chip says so.
  const kinds = card(page, "What bots do");
  await expect(kinds.getByRole("list", { name: "Outside published bots by what they do" }).getByRole("listitem")).toHaveCount(11);
  await kinds.getByRole("button", { name: /^Games: / }).click();
  const bots = page.getByRole("table", { name: "Bots", exact: true });
  await expect(card(page, "All bots").getByRole("button", { name: /^Games, \d+ bots?$/ })).toHaveAttribute("aria-pressed", "true");
  const rows = bots.getByRole("row");
  const count = await rows.count();
  expect(count).toBeGreaterThan(1);
  for (let index = 1; index < count; index++) await expect(rows.nth(index)).toContainText("Games");
  await kinds.getByRole("button", { name: /^Games: / }).click();
  await expect(card(page, "All bots").getByRole("button", { name: /^All kinds, / })).toHaveAttribute("aria-pressed", "true");
  await kinds.getByText("What each kind means").click();
  await expect(kinds.getByText("Tickets and help desks")).toBeVisible();
  await expect(card(page, "Who it's for").getByText("Music")).toBeVisible();
  await expect(card(page, "Features bots use").getByText("Slash commands")).toBeVisible();
  // Needs a look is on Support now: All bots comes right after the bot charts.
  await expect(card(page, "Needs a look")).toHaveCount(0);
  const order = await page.getByRole("region").evaluateAll((regions) => regions.map((region) => region.getAttribute("aria-label")));
  expect(order.indexOf("All bots")).toBe(order.indexOf("Runs on") + 1);
  // An owner in the bots table: their row in Top builders, opened.
  await bots.getByRole("button", { name: "juno" }).first().click();
  await expect(page.getByRole("table", { name: "juno's bots" })).toBeVisible();
  await expect(people.getByRole("button", { name: "juno", expanded: true })).toBeFocused();

  // Servers: each counted once; sizes, kinds, languages, how chatty, the largest.
  await expect(page.getByText("Servers with an outside bot", { exact: true }).locator("..")).toContainText("7");
  await expect(card(page, "Server size").getByText("1,000+")).toBeVisible();
  await expect(card(page, "Server size").getByText(/1 more server isn't counted yet/)).toBeVisible();
  await expect(card(page, "Personal or community?").getByRole("img", { name: /Community \d+, Personal \d+/ })).toBeVisible();
  await expect(card(page, "Server language").getByText("English", { exact: true })).toBeVisible();
  await card(page, "Server language").getByRole("button", { name: "More" }).click();
  await expect(card(page, "Server language").getByText(/Community servers only: other servers default to English/)).toBeVisible();
  await expect(card(page, "How chatty each server is").getByRole("listitem").first()).toContainText("Clube do Livro");
  await expect(page.getByRole("table", { name: "Largest servers" }).getByRole("row").nth(1)).toContainText("Pixel Arcade");
  await expect(card(page, "Runs on").getByText("Owner's own Discord app", { exact: true })).toBeVisible();
});

test("Usage's Test channels: the week's figures, people testing each day, camel-builder's question, the picker and what copies caught", async ({ page }) => {
  await page.goto(`${TEAM}&tab=usage`);
  await expect(page.getByRole("heading", { name: "Test channels", exact: true })).toBeVisible();
  await expect(page.getByText("Whether people try their bots in a copy of their real server, and what that catches.")).toBeVisible();
  // Between Bots and Servers.
  await expect(page.getByRole("heading", { level: 2 })).toContainText(["People", "Bots", "Test channels", "Servers"]);
  const stat = (label: string) => page.getByText(label, { exact: true }).locator("..");
  await expect(stat("Testing in their real server")).toContainText(/\d+ of \d+\s*\d+%/);
  await expect(stat("Testing in their real server")).toContainText("People who tried a bot in its test channel");
  await expect(stat("Picked by them")).toContainText(/\d+%\s*\d+ of [\d,]+ runs/);
  await expect(stat("Picked by them")).toContainText("The rest were worked out from the one server a bot is in");
  for (const reason of ["camelBot left the server", "Discord didn't answer", "They don't manage it anymore"]) await expect(stat("Copies that failed")).toContainText(reason);

  const days = card(page, "People testing each day");
  await expect(days.getByRole("img", { name: "People testing in a copy of their server and in the made-up server, each day of the last 30" })).toBeVisible();
  await expect(days.getByRole("list", { name: "Legend" })).toHaveText(/In a copy of their server.*In the made-up server/);

  const asked = card(page, "Which server is this bot for?");
  await expect(asked).toContainText(/\d+\s*shown/);
  await expect(asked.getByRole("listitem")).toHaveText([/^A server\d+$/, /^Another serverOf those, \d+ picked one\d+$/, /^Lots of servers\d+$/, /^Not now\d+$/, /^No answer\d+$/]);
  const picker = card(page, "The server picker");
  await expect(picker).toContainText(/\d+\s*opened/);
  await expect(picker.getByRole("listitem")).toHaveText([/^Picked a server\d+$/, /^Picked the made-up server\d+$/, /^Add camelBot clicked\d+$/]);
  await expect(card(page, "What it caught").getByRole("listitem")).toHaveText([
    /^A #channel the server doesn't havein \d+ bots\d+$/, /^A #channel written as plain textin \d+ bots\d+$/, /^A role above the bot'sin \d+ bots\d+$/,
  ]);

  // Before anyone has tested: each card says it fills in; and a server without the tool says it shows once it's updated.
  await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=usage");
  for (const title of ["People testing each day", "What it caught", "Which server is this bot for?", "The server picker"]) {
    await expect(card(page, title).getByText("Fills in as people try their bots in test channels.")).toBeVisible();
  }
  await expect(stat("Testing in their real server")).toContainText("—");
  await page.goto("/ops?mock=seeded&fast&mockOps=old&tab=usage");
  await expect(card(page, "What it caught").getByText(/^Shows once the server is updated/)).toBeVisible();
  await expect(page.getByText("Testing in their real server", { exact: true })).toHaveCount(0);
});

test("before the profiler's first rounds and the servers' first count, each card says what will show and when", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=usage");
  await expect(card(page, "What bots do").getByText(/The profiler hasn't looked at any published bots yet\. It reads 20 every 15 minutes/)).toBeVisible();
  await expect(card(page, "Who it's for").getByText(/Shows once the profiler has looked at published bots/)).toBeVisible();
  await expect(card(page, "Server size").getByText(/^Sizes show after the next count/)).toBeVisible();
  await expect(card(page, "How chatty each server is").getByText(/Fills in as bots see messages/)).toBeVisible();
  await expect(card(page, "Largest servers").getByText(/^Shows after the next count/)).toBeVisible();
  // Bots with nothing yet from the profiler say so, rather than a blank.
  await expect(page.getByRole("table", { name: "Bots", exact: true }).getByText("not looked at yet").first()).toBeVisible();
  await page.getByRole("tab", { name: "Growth" }).click();
  await expect(card(page, "Do builders come back?").getByText(/No outside sign-ups in the last 12 weeks yet/)).toBeVisible();
  await expect(card(page, "Do bots stay in use?").getByText(/No outside bots went live in the last 12 weeks yet/)).toBeVisible();
  await page.getByRole("tab", { name: "Support" }).click();
  await expect(card(page, "Needs a look").getByText(/Nothing flagged yet/)).toBeVisible();
  await expect(card(page, "Needs a look").getByText(/wouldn't read/)).toHaveCount(0);
});

test("Support: the week's blockers, who got stuck and how, each day, the bots failing a lot and the latest reports", async ({ page }) => {
  await page.goto(`${TEAM}&tab=support`);
  await expect(page.getByRole("tab", { name: "Support" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("heading", { level: 2, name: "What blocks builders" })).toBeVisible();
  await expect(page.getByText(/^Who's stuck, and which bots need a look\./)).toBeVisible();
  const figures = page.getByRole("region", { name: "What blocked builders, last 7 days" });
  for (const label of ["Hit their daily budget", "camel-builder errors", "Refused by the AI", "Issue reports", "Own apps to fix", "Bots failing a lot"]) {
    await expect(figures.getByText(label, { exact: true })).toBeVisible();
  }
  // The mock's week: Juno and Nico at their budget, Tamsin's and Nico's apps needing a new token; the team's left out.
  await expect(figures.getByText(/^turned away 17 times$/)).toBeVisible();
  await expect(figures.getByText("right now · 2 need a new token, 0 turned off")).toBeVisible();
  await page.getByText("What these figures mean").click();
  await expect(page.getByRole("definition").filter({ hasText: /Each message it turned away is one time/ })).toBeVisible();

  // Who got stuck, the latest first: what happened as chips, how many times, when; Rowan (the team) in none.
  const people = page.getByRole("table", { name: "People who got stuck" });
  await expect(people.getByRole("row")).toHaveCount(9);
  await expect(people.getByRole("row").nth(1)).toContainText("juno");
  await expect(people.getByRole("row", { name: /juno/ })).toContainText("hit their budget");
  await expect(people.getByRole("row", { name: /tamsin/ }).getByText("their app needs a new token")).toHaveClass(/text-dc-red-text/);
  await expect(people.getByRole("row", { name: /tamsin/ })).toContainText("reported a problem");
  await expect(people.getByRole("row", { name: /marlowe/ })).toContainText("the AI refused");
  await expect(figures.getByText(/ failed replies$/)).toBeVisible();
  await expect(people).not.toContainText("Rowan");
  // Sortable, and searched by what happened.
  await people.getByRole("columnheader", { name: "Times" }).getByRole("button").click();
  await expect(people.getByRole("columnheader", { name: "Times" })).toHaveAttribute("aria-sort", "descending");
  await expect(people.getByRole("row").nth(1)).toContainText("juno");
  await page.getByRole("searchbox", { name: "Search people or what happened" }).fill("new token");
  await expect(people.getByRole("row")).toHaveCount(3);
  await page.getByRole("searchbox", { name: "Search people or what happened" }).fill("nobody like this");
  await expect(people.getByText("Nobody matches.")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search people or what happened" }).fill("");

  // Each day of the last 14, stacked by what it was, with a table view.
  const days = card(page, "Blockers per day");
  await expect(days.getByRole("img", { name: /^What blocked builders per day: \d+ times in 14 days$/ })).toBeVisible();
  for (const part of ["Hit their budget", "camel-builder errors", "Refused by the AI", "Issue reports"]) await expect(days.getByRole("list", { name: "Legend" })).toContainText(part);
  await days.getByText("Table view").click();
  await expect(days.getByRole("columnheader", { name: "People" })).toBeVisible();

  // Bots failing a lot: Sable's, with its share and its most common problem in words; the rest below the line.
  const failing = page.getByRole("table", { name: "Bots failing a lot" });
  await expect(failing.getByRole("row")).toHaveCount(2);
  await expect(failing.getByRole("row").nth(1)).toContainText("sable");
  await expect(failing.getByRole("row").nth(1)).toContainText("Its code threw an error");
  await expect(failing.getByRole("row").nth(1)).toContainText(/\d+% of its failures/);
  await expect(failing.getByRole("columnheader", { name: "Share failed" })).toBeVisible();
  await expect(failing.getByRole("row").nth(1).getByRole("cell").nth(2)).toHaveText(/^\d+%$/);
  await expect(card(page, "Bots failing a lot").getByText(/^\d+ more bots failed now and then, too little to count here\.$/)).toBeVisible();

  // The latest reports, the tool's one line only; the team's own left out.
  const reports = card(page, "Recent issue reports").getByRole("list", { name: "Issue reports" });
  await expect(reports.getByRole("listitem")).toHaveCount(2);
  await expect(reports.getByRole("listitem").first()).toContainText("kit");
  await expect(reports).toContainText("Discord refuses the bot token");
  await expect(reports).toContainText("1 reply from us");
  await expect(reports).not.toContainText("Testing the report flow");

  // A person opens their row in Usage's Top builders.
  await people.getByRole("button", { name: "nico" }).click();
  await expect(page).toHaveURL(/tab=usage/);
  await expect(page.getByRole("table", { name: "Top builders" }).getByRole("button", { name: "nico", expanded: true })).toBeFocused();
  // A failing bot opens Usage's bots table, searched for it.
  await page.getByRole("tab", { name: "Support" }).click();
  await page.getByRole("table", { name: "Bots failing a lot" }).getByRole("button", { name: "weather" }).click();
  await expect(page.getByRole("searchbox", { name: "Search bots, owners or what they do" })).toHaveValue("weather");
});

test("Support's Needs a look: compact, the reasons as words, what it does opens; refusals apart in one closed line", async ({ page }) => {
  await page.goto(`${TEAM}&tab=support`);
  const look = card(page, "Needs a look");
  const table = look.getByRole("table", { name: "Needs a look" });
  // One flagged for spam; the bot the AI wouldn't read isn't in the list, nor in its count.
  await expect(table.getByRole("row")).toHaveCount(2);
  await expect(table.getByRole("row").nth(1).getByText("Spam", { exact: true })).toHaveAttribute("title", "Sends spam or mass messages");
  await expect(look.getByText(/^1\s?flagged · \d+ looked at$/)).toBeVisible();
  await expect(table).not.toContainText("wouldn't read");
  const summary = table.getByRole("button", { name: /Sends a quote to every member/ });
  await expect(summary).toHaveAttribute("aria-expanded", "false");
  await summary.click();
  await expect(summary).toHaveAttribute("aria-expanded", "true");
  const refused = look.getByText("1 bot the AI wouldn't read");
  await expect(look.getByRole("list", { name: "Bots the AI wouldn't read" })).toBeHidden();
  await refused.click();
  await expect(look.getByRole("list", { name: "Bots the AI wouldn't read" }).getByRole("listitem")).toHaveCount(1);
  await expect(look.getByText(/That alone isn't a sign of harm/)).toBeVisible();
  // Its owner opens their row in Usage.
  await table.getByRole("button", { name: "rook" }).click();
  await expect(page.getByRole("table", { name: "Top builders" }).getByRole("button", { name: "rook", expanded: true })).toBeVisible();
});

test("Support in a busy week: the 10 most serious first, then Show all; what the AI wouldn't read kept apart", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=busy&tab=support");
  const look = card(page, "Needs a look");
  const table = look.getByRole("table", { name: "Needs a look" });
  await expect(table.getByRole("row")).toHaveCount(11);
  // Logins and raid tools first, then scams, then the rest.
  await expect(table.getByRole("row").nth(1)).toContainText("Steals logins");
  const whys = await table.getByRole("row").evaluateAll((rows) => rows.slice(1).map((row) => row.querySelectorAll("td")[2].textContent));
  expect(whys.findIndex((why) => why!.includes("Raid tool"))).toBeLessThan(whys.findIndex((why) => why!.includes("Spam")));
  const all = look.getByRole("button", { name: /^Show all \d+$/ });
  const total = Number((await all.textContent())!.replace(/\D/g, ""));
  expect(total).toBeGreaterThan(10);
  await expect(look.getByText(new RegExp(`^${total}\\s?flagged`))).toBeVisible();
  await all.click();
  await expect(table.getByRole("row")).toHaveCount(total + 1);
  await look.getByRole("button", { name: "Show fewer" }).click();
  await expect(table.getByRole("row")).toHaveCount(11);
  // Refused ones: one closed line, out of the list and its count.
  await expect(look.getByText(/^\d+ bots the AI wouldn't read$/)).toBeVisible();
  await expect(table).not.toContainText("wouldn't read");
  // Many people stuck: the first 10, then all of them.
  const people = page.getByRole("table", { name: "People who got stuck" });
  await expect(people.getByRole("row")).toHaveCount(11);
  await card(page, "People who got stuck").getByRole("button", { name: /^Show all \d+$/ }).click();
  await expect(people.getByRole("row")).not.toHaveCount(11);
});

test("Support's tab is in the address and the history, between Creators and Health", async ({ page }) => {
  await page.goto(TEAM);
  await expect(page.getByRole("tab")).toHaveText(["Growth", "Usage", "Money", "Creators", "Support", "Health", "Triage"]);
  await page.getByRole("tab", { name: "Usage" }).click();
  await page.getByRole("tab", { name: "Support" }).click();
  await expect(page).toHaveURL(/tab=support/);
  await page.getByRole("tab", { name: "Health" }).click();
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Support" })).toHaveAttribute("aria-selected", "true");
  await expect(card(page, "People who got stuck")).toBeVisible();
  await page.goBack();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
  await page.goForward();
  await expect(page.getByRole("tab", { name: "Support" })).toHaveAttribute("aria-selected", "true");
  // Its link opens it, and the arrow keys walk through it.
  await page.reload();
  await expect(card(page, "Needs a look")).toBeVisible();
  await page.getByRole("tab", { name: "Support" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page).toHaveURL(/tab=health/);
  await page.keyboard.press("ArrowLeft");
  await expect(page).toHaveURL(/tab=support/);
  // A search is kept while another tab is open.
  await page.getByRole("searchbox", { name: "Search people or what happened" }).fill("budget");
  await page.getByRole("tab", { name: "Growth" }).click();
  await page.getByRole("tab", { name: "Support" }).click();
  await expect(page.getByRole("searchbox", { name: "Search people or what happened" })).toHaveValue("budget");
});

test("Support on a server without its tools (404): each card says it shows once the server is updated; Needs a look still shows", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=old&tab=support");
  for (const name of ["People who got stuck", "Blockers per day", "Bots failing a lot", "Recent issue reports"]) {
    await expect(card(page, name).getByText(/^Shows once the server is updated/)).toBeVisible();
    await expect(card(page, name).getByRole("alert")).toHaveCount(0);
  }
  await expect(page.getByRole("region", { name: "What blocked builders, last 7 days" }).getByText("Shows once the server is updated")).toHaveCount(6);
  await expect(card(page, "Needs a look").getByRole("table")).toBeVisible();
});

test("Health: the figures, findings and nodes, camelRun's spend and the profiler's against their caps", async ({ page }) => {
  await page.goto(`${TEAM}&tab=health`);
  const findings = card(page, "Watcher findings");
  await expect(findings.getByRole("listitem")).toHaveCount(3);
  await expect(findings.getByRole("listitem").first()).toContainText("need a new token");
  await expect(findings.getByText("Fixed", { exact: true })).toBeVisible();
  await expect(findings.getByText("Own app needs a fix")).toBeVisible();
  // Each finding's class: who hears of it.
  await expect(findings.getByRole("listitem").first()).toContainText("user fault");
  await expect(findings.getByText("platform fault", { exact: true })).toBeVisible();
  await card(page, "Watcher findings").getByRole("button", { name: "More" }).click();
  await expect(card(page, "Watcher findings").getByText(/Platform faults are emailed as they open/)).toBeVisible();
  await expect(card(page, "Nodes").getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("meter", { name: "camelRun spend of this month's cap" })).toHaveAttribute("aria-valuenow", "52");
  await expect(page.getByText("d751562").first()).toBeVisible();
  // The shared app's reach against Discord's review line.
  await expect(page.getByText("Shared app reach")).toBeVisible();
  await expect(page.getByText("4,210 users")).toBeVisible();
  await expect(page.getByRole("meter", { name: "Users the camel app reaches, of Discord's privileged-intent review line" })).toHaveAttribute("aria-valuenow", "42");
  const profiler = card(page, "Bot profiler");
  await expect(profiler.getByText("$0.34")).toBeVisible();
  await expect(profiler.getByText(/of \$20\.00 cap/)).toBeVisible();
  await expect(profiler.getByRole("meter", { name: "Bot profiler spend of this month's cap" })).toHaveAttribute("aria-valuenow", "2");
});

test("Health's spend: the month at its pace, per builder and per bot, each day by what it went to, who and which bots; the team kept apart unless counted in", async ({ page }) => {
  await page.goto(`${TEAM}&tab=health`);
  const figures = page.getByRole("region", { name: "Spend figures" });
  // The month against camelRun's cap, at the last 7 days' pace; and what the days cost per builder and per bot used.
  await expect(figures.getByText("This month, at this pace")).toBeVisible();
  await expect(figures.getByText(/^\$521 so far of the \$1,000 cap · \$[\d.,]+ a day, the last 7 days$/)).toBeVisible();
  await expect(figures.getByRole("meter", { name: "This month's spend at this pace, of camelRun's cap" })).toBeVisible();
  await expect(figures.getByText(/^camel-builder and test runs, \d+ people messaged it, team accounts left out$/)).toBeVisible();
  await expect(figures.getByText(/^bots' own AI, \d+ bots in use, team accounts left out$/)).toBeVisible();

  const perDay = card(page, "Spend per day");
  await expect(perDay.getByRole("img", { name: /^AI spend per day: \$[\d,]+\.\d\d in 30 days$/ })).toBeVisible();
  const legend = perDay.getByRole("list", { name: "Legend" });
  for (const part of ["camel-builder", "Test runs", "Bots' own AI", "Team accounts", "Not matched to anyone"]) await expect(legend.getByText(part, { exact: true })).toBeVisible();
  // What the days can't say, plainly.
  await expect(perDay.getByText(/^Before \w+ \d+, camel-builder's spend is rebuilt from its chat history/)).toBeVisible();
  await expect(perDay.getByText(/we counted \$[\d.]+ more than camelRun did/)).toBeVisible();
  // The table view: each day's parts and camelRun's total, in dollars.
  await perDay.getByText("Table view").click();
  await expect(perDay.getByRole("columnheader", { name: "camelRun's total" })).toBeVisible();
  await expect(perDay.getByRole("cell", { name: /^\$[\d,]+\.\d\d$/ }).first()).toBeVisible();

  const spenders = page.getByRole("table", { name: "Top spenders" });
  await expect(spenders.getByRole("row").nth(1)).toBeVisible();
  await expect(spenders.getByText("team", { exact: true })).toHaveCount(0);
  const bots = page.getByRole("table", { name: "Most expensive bots" });
  await expect(bots.getByText("team-test")).toHaveCount(0);
  // Counted in: the team's spend joins everyone's, and its accounts and bots are listed.
  await page.getByText("Count team accounts").click();
  await expect(legend.getByText("Team accounts", { exact: true })).toHaveCount(0);
  await expect(bots.getByText("team-test")).toBeVisible();
  await expect(figures.getByText(/team accounts left out/)).toHaveCount(0);
  await page.getByRole("group", { name: "Spend days shown" }).getByRole("button", { name: "7 days" }).click();
  await expect(perDay.getByRole("img", { name: /in 7 days$/ })).toBeVisible();
  await expect(figures.getByText("In these 7 days")).toBeVisible();

  // A spender opens their row in Usage's Top builders.
  const first = spenders.getByRole("row").nth(1).getByRole("button");
  const name = (await first.textContent())!;
  await first.click();
  await expect(page).toHaveURL(/tab=usage/);
  const opened = page.getByRole("table", { name: "Top builders" }).getByRole("button", { name, expanded: true });
  await expect(opened).toBeVisible();
  await expect(opened).toBeFocused();
  // And a bot, Usage's bots table, searched for it.
  await page.getByRole("tab", { name: "Health" }).click();
  const bot = page.getByRole("table", { name: "Most expensive bots" }).getByRole("row").nth(1).getByRole("button").first();
  const botName = (await bot.textContent())!;
  await bot.click();
  await expect(page.getByRole("searchbox", { name: "Search bots, owners or what they do" })).toHaveValue(botName);
  await expect(page.getByRole("table", { name: "Bots", exact: true }).getByRole("row").nth(1)).toContainText(botName);
});

test("Health's spend just after the release, and on a server without it: calm, true notes; never a failure", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=health");
  const perDay = card(page, "Spend per day");
  await expect(perDay.getByRole("img", { name: "AI spend per day: camelRun's total not known for these 30 days" })).toBeVisible();
  await expect(perDay.getByText(/^camelRun's daily total hasn't been read yet \(it is read every 5 minutes\)/)).toBeVisible();
  await expect(perDay.getByText(/^Before \w+ \d+, camel-builder's spend will be rebuilt from its chat history: it shows here once that's done\.$/)).toBeVisible();
  await expect(perDay.getByRole("list", { name: "Legend" }).getByText("Not matched to anyone")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Spend figures" }).getByText("camelRun's daily total isn't read yet")).toBeVisible();

  await page.goto("/ops?mock=seeded&fast&mockOps=old&tab=health");
  for (const name of ["Spend per day", "Top spenders", "Most expensive bots"]) {
    await expect(card(page, name).getByText(/^Shows once the server is updated/)).toBeVisible();
    await expect(card(page, name).getByRole("alert")).toHaveCount(0);
  }
  await expect(page.getByRole("region", { name: "Spend figures" }).getByText("Shows once the server is updated")).toHaveCount(4);
});

test("Triage: the agent's state, each problem with its issue and next step, those without one apart, and the themes", async ({ page }) => {
  await page.goto(`${TEAM}&tab=triage`);
  await expect(page.getByRole("tab", { name: "Triage" })).toHaveAttribute("aria-selected", "true");
  const now = page.getByRole("region", { name: "The triage agent now" });
  for (const text of ["Live", "qaml-ai/camel-bots", "Emailed", "6m ago", "Closed", "Writes go through", "of 7 filed"]) await expect(now.getByText(text, { exact: true })).toBeVisible();
  await expect(now.getByText("Open issues").locator("..")).toContainText("6");

  // Problems with an issue: linked to GitHub, where each stands, and what the agent will do.
  const filed = page.getByRole("table", { name: "Problems with an issue" });
  await expect(filed.getByRole("row")).toHaveCount(5);
  await expect(card(page, "Problems with an issue").getByText(/^3\s*open · 1 closed$/)).toBeVisible();
  const issue = filed.getByRole("link", { name: "#41 Bots fail in their handlers: reading the guild in a DM" });
  await expect(issue).toHaveAttribute("href", "https://github.com/qaml-ai/camel-bots/issues/41");
  await expect(issue).toHaveAttribute("target", "_blank");
  const handler = filed.getByRole("row", { name: /Bot events failing/ });
  await expect(handler).toContainText("user fault");
  await expect(handler).toContainText("user-code");
  await expect(handler.getByRole("cell").nth(3)).toHaveText("2");
  await expect(handler.getByRole("cell").nth(4)).toHaveText("2");
  await expect(handler).toContainText("its list keeps itself up to date");
  // A person's by-design label holds it; a person closed another; a critical one the agent will comment on.
  await expect(filed.getByRole("row", { name: /Own app needs a fix/ })).toContainText("Held: by-design");
  await expect(filed.getByRole("row", { name: /camel-builder tool errors/ })).toContainText("Closed by a person");
  const critical = filed.getByRole("row", { name: /Server errors/ });
  await expect(critical).toContainText("critical");
  await expect(critical).toContainText("Comment");
  await expect(critical).toContainText("it materially changed");

  // Those without an issue: one closed line, opened to the agent's reasons.
  await expect(page.getByRole("table", { name: "Problems without an issue" })).toBeHidden();
  await page.getByText("4 problems without an issue").click();
  const unfiled = page.getByRole("table", { name: "Problems without an issue" });
  await expect(unfiled.getByRole("row")).toHaveCount(5);
  await expect(unfiled.getByRole("row", { name: /Own app can't connect/ })).toContainText("Draft replies");
  await expect(unfiled.getByRole("row", { name: /Alarm: bots-5xx/ })).toContainText("a brief alarm, over by itself");

  // The themes: how many asked, what the agent found in the code, and what it does next.
  const themes = page.getByRole("table", { name: "Feature requests and report themes" });
  await expect(themes.getByRole("row")).toHaveCount(4);
  const copy = themes.getByRole("row", { name: /Feature: copy bot to server/ });
  await expect(copy.getByRole("cell").nth(2)).toHaveText("2");
  await expect(copy).toContainText("shipped in #180");
  await expect(copy).toContainText("Note for requesters");
  await expect(themes.getByRole("row", { name: /Report: token refused/ })).toContainText("by-design");
  await expect(themes.getByRole("row", { name: /Feature: dark mode/ })).toContainText("Check the code");
  // Read-only: nothing on the tab closes, labels, comments on or reopens an issue.
  await expect(page.getByRole("tabpanel").getByRole("button", { name: /close|label|comment|reopen|file/i })).toHaveCount(0);
});

test("Triage: a row opens to its issue as last written, its occurrences, findings and errors; a theme's to its requesters' reports", async ({ page }) => {
  await page.goto(`${TEAM}&tab=triage`);
  const filed = page.getByRole("table", { name: "Problems with an issue" });
  await filed.getByRole("row", { name: /Bot events failing/ }).getByRole("button", { expanded: false }).click();
  const issue = filed.getByRole("region", { name: "Issue" });
  await expect(issue.getByRole("link", { name: /#41 Bots fail in their handlers/ })).toHaveAttribute("href", "https://github.com/qaml-ai/camel-bots/issues/41");
  // The agent's Markdown as elements: headings, code, a link; anything like HTML stays text.
  await expect(issue.getByRole("heading", { name: "What is wrong" })).toBeVisible();
  await expect(issue.locator("code", { hasText: "ctx.guild" })).toBeVisible();
  await expect(issue.getByRole("link", { name: "the bot guide" })).toHaveAttribute("href", /docs\/bot-authoring\.md$/);
  await expect(issue.getByText("One bot's error quoted <img src=x onerror=alert(1)> from its reply.")).toBeVisible();
  await expect(page.locator('img[src="x"]')).toHaveCount(0);
  await expect(filed.getByRole("region", { name: "Next" })).toContainText("its list keeps itself up to date");
  // Its occurrences, open first; the findings behind them; the errors of its bots.
  const occurrences = filed.getByRole("list", { name: "Occurrences" }).getByRole("listitem");
  await expect(occurrences).toHaveCount(3);
  await expect(occurrences.first()).toContainText("12 of 80 events failed");
  await expect(occurrences.nth(1)).toContainText("a draft reply for its owner is kept");
  await expect(occurrences.last()).toContainText("Fixed");
  await expect(filed.getByRole("list", { name: "Findings" }).getByRole("listitem")).toHaveCount(3);
  const errors = filed.getByRole("region", { name: "Matching errors" });
  await expect(errors).toContainText("in the last 48 hours");
  await expect(errors.getByRole("listitem")).toHaveCount(2);
  await expect(errors.getByRole("listitem").first()).toContainText("TypeError: Cannot read properties of undefined");
  // Opened rows stay open while another tab is.
  await page.getByRole("tab", { name: "Health" }).click();
  await page.getByRole("tab", { name: "Triage" }).click();
  await expect(filed.getByRole("region", { name: "Issue" })).toBeVisible();

  // A theme: its status and the reports of the people who asked, their other reports of that week too.
  const themes = page.getByRole("table", { name: "Feature requests and report themes" });
  await themes.getByRole("row", { name: /Feature: copy bot to server/ }).getByRole("button", { expanded: false }).click();
  await expect(themes.getByRole("region", { name: "Issue" })).toContainText("Status: shipped in #180");
  await expect(themes.getByRole("region", { name: "Issue" })).toContainText("2 people asked");
  const reports = themes.getByRole("region", { name: "What the requesters reported" });
  await expect(reports).toContainText("may include a requester's other reports from that week");
  await expect(reports.getByRole("listitem")).toHaveCount(2);
  await expect(reports).toContainText("Wants a way to copy a bot into a second server");
  await expect(reports).toContainText("A command in their bot fails");
  // A requester's name opens their row in Usage.
  await reports.getByRole("button", { name: "mira" }).click();
  await expect(page.getByRole("tab", { name: "Usage" })).toHaveAttribute("aria-selected", "true");
});

test("Triage in the dry run, off on this node, and on a server without it: calm, true notes; never a failure", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=triage");
  await expect(page.getByRole("region", { name: "The triage agent now" }).getByText("Dry run", { exact: true })).toBeVisible();
  await expect(page.getByText(/^Dry run: these are the issues it would have filed/)).toBeVisible();
  const filed = page.getByRole("table", { name: "Problems with an issue" });
  await expect(filed.getByText("Bots fail in their handlers: reading the guild in a DM")).toBeVisible();
  await expect(filed.getByRole("link")).toHaveCount(0);

  await page.goto("/ops?mock=seeded&fast&mockOps=triage-off&tab=triage");
  for (const name of ["Problems with an issue", "Feature requests and report themes"]) {
    await expect(card(page, name).getByText(/^The alert-triage agent is off on this node/)).toBeVisible();
    await expect(card(page, name).getByRole("table")).toHaveCount(0);
  }
  await expect(page.getByRole("region", { name: "The triage agent now" })).toHaveCount(0);

  await page.goto("/ops?mock=seeded&fast&mockOps=old&tab=triage");
  for (const name of ["Problems with an issue", "Feature requests and report themes"]) {
    await expect(card(page, name).getByText(/^Shows once the server is updated/)).toBeVisible();
    await expect(card(page, name).getByRole("alert")).toHaveCount(0);
  }
});

test("the team reaches it from the account menu; nobody else sees it there", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockOps=team");
  const icons = () => page.locator('link[rel="icon"]').evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  const appIcons = await icons();
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Settings", "Team dashboard", "Sign out"]);
  await page.getByRole("menuitem", { name: "Team dashboard" }).click();
  await expect(page).toHaveURL(/\/ops$/);
  await expect(page.getByRole("heading", { level: 1, name: "camelBots ops" })).toBeVisible();
  // Kept open in a tab: an amber icon, and "Ops" first. Leaving it, the app's own again.
  await expect(page).toHaveTitle("Ops · Camel");
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute("href", "/favicon-ops.svg");
  await expect(page.locator('link[rel="icon"][sizes="32x32"]')).toHaveAttribute("href", "/favicon-32-ops.png");
  // On every tab.
  await page.getByRole("tab", { name: "Health" }).click();
  await expect(page).toHaveTitle("Ops · Camel");
  await page.getByRole("link", { name: "Camel", exact: true }).click();
  await expect(page).toHaveTitle("Camel");
  await expect.poll(icons).toEqual(appIcons);

  await page.goto("/?mock=seeded&fast");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await expect(page.getByRole("menuitem", { name: "Team dashboard" })).toHaveCount(0);
});

test("anyone off the team: a plain word, and no data", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&tab=usage");
  await expect(page.getByRole("heading", { name: "This page is for the camelBots team" })).toBeVisible();
  await expect(page.getByText("camelBots ops")).toHaveCount(0);
  await expect(page.getByRole("table")).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  // The app's own icon and title: only the dashboard has the amber ones.
  await expect(page).toHaveTitle("Camel");
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute("href", /^\/favicon(-staging)?\.svg$/);
  await page.getByRole("link", { name: "Back to Camel" }).click();
  await expect(page).toHaveURL(/\/(\?.*)?$/);
});

test("signed out: Sign in with Discord comes back to /ops", async ({ page }) => {
  await page.goto("/ops?mock=new&fast&mockOps=team");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page).toHaveURL(/\/ops(\?|$)/);
  await expect(page.getByRole("heading", { level: 1, name: "camelBots ops" })).toBeVisible();
});

test("a tool that fails says so in its card, with Try again; loading shows placeholders", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fail");
  await expect(card(page, "Bots created").getByRole("alert")).toContainText("Failed to load");
  await expect(card(page, "Sign-ups, by where they came from").getByRole("button", { name: "Try again" })).toBeVisible();
  await page.getByRole("tab", { name: "Usage" }).click();
  await expect(card(page, "All bots").getByRole("alert")).toContainText("Failed to load");

  await page.goto("/ops?mock=seeded&fast&mockOps=slow&tab=usage");
  await expect(card(page, "All bots").getByLabel("Loading")).toBeVisible();
  await expect(page.getByRole("table", { name: "Bots", exact: true })).toBeVisible({ timeout: 10_000 });
});
