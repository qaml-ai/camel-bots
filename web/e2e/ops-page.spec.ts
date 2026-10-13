import { expect, test, type Page } from "@playwright/test";

/**
 * The team's dashboard (/ops): three tabs, each in the address. The team sees the figures; anyone else sees no data;
 * signed out, a way to sign in.
 */

const TEAM = "/ops?mock=seeded&fast&mockOps=team";
const card = (page: Page, name: string) => page.getByRole("region", { name, exact: true });

test("Growth: the week's figures, the days' trends, Bot activity, the funnel, the median time to a live bot, and who comes back", async ({ page }) => {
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
  for (const title of ["Bots created", "Bots that went live", "Active builders", "Messages to camel-builder", "Bots used", "People reached"]) await expect(card(page, title)).toBeVisible();
  await expect(card(page, "Active builders").getByText("a day on average")).toBeVisible();
  await expect(card(page, "Bots used").getByText(/only commands and buttons count/)).toBeVisible();

  // Bot activity, as before: 7 days of hourly columns of times used, quiet work and AI work their own layers; what bots
  // saw but didn't act on, on a switch; days past a week.
  const activity = card(page, "Bot activity");
  await expect(activity.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(activity.getByRole("img", { name: /per hour: [\d,]+ times used, [\d,]+ failed$/ })).toBeVisible();
  const legend = activity.getByRole("list", { name: "Legend" });
  for (const layer of ["Commands and buttons", "Responded to messages", "Worked quietly", "AI working", "Failed"]) await expect(legend).toContainText(layer);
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
  await expect(card(page, "Do builders come back?").getByText("Still going: that week isn't over for everyone yet")).toBeVisible();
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
  // Needs a look: the reason in plain words.
  await expect(card(page, "Needs a look").getByText("Sends spam or mass messages")).toBeVisible();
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
  await expect(card(page, "Server language").getByText(/Community servers only: other servers default to English/)).toBeVisible();
  await expect(card(page, "How chatty each server is").getByRole("listitem").first()).toContainText("Clube do Livro");
  await expect(page.getByRole("table", { name: "Largest servers" }).getByRole("row").nth(1)).toContainText("Pixel Arcade");
  await expect(card(page, "Runs on").getByText("Owner's own Discord app", { exact: true })).toBeVisible();
});

test("before the profiler's first rounds and the servers' first count, each card says what will show and when", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fresh&tab=usage");
  await expect(card(page, "What bots do").getByText(/The profiler hasn't looked at any published bots yet\. It reads 20 every 15 minutes/)).toBeVisible();
  await expect(card(page, "Who it's for").getByText(/Shows once the profiler has looked at published bots/)).toBeVisible();
  await expect(card(page, "Needs a look").getByText(/Nothing flagged yet/)).toBeVisible();
  await expect(card(page, "Server size").getByText(/^Sizes show after the next count/)).toBeVisible();
  await expect(card(page, "How chatty each server is").getByText(/Fills in as bots see messages/)).toBeVisible();
  await expect(card(page, "Largest servers").getByText(/^Shows after the next count/)).toBeVisible();
  // Bots with nothing yet from the profiler say so, rather than a blank.
  await expect(page.getByRole("table", { name: "Bots", exact: true }).getByText("not looked at yet").first()).toBeVisible();
  await page.getByRole("tab", { name: "Growth" }).click();
  await expect(card(page, "Do builders come back?").getByText(/No outside sign-ups in the last 12 weeks yet/)).toBeVisible();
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

test("the team reaches it from the account menu; nobody else sees it there", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockOps=team");
  const icons = () => page.locator('link[rel="icon"]').evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  const appIcons = await icons();
  await page.getByRole("button", { name: "Rowan: your account" }).click();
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
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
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
