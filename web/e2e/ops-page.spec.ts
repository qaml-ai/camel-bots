import { expect, test, type Page } from "@playwright/test";

/** The team's dashboard (/ops): the team sees the figures; anyone else sees no data; signed out, a way to sign in. */

const card = (page: Page, name: string) => page.getByRole("region", { name });

test("the team: figures, charts, findings, health and the tables, with search, the team switch and sorting", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=team");
  await expect(page.getByRole("heading", { level: 1, name: "camelBots usage" })).toBeVisible();
  // The mock's 18 outside accounts; the team's two aren't counted.
  const figures = page.getByRole("region", { name: "Headline figures, outside users" });
  await expect(figures.getByText("Outside sign-ups")).toBeVisible();
  await expect(page.getByText(/^18 outside people have signed up;/)).toBeVisible();
  await expect(figures.getByText("Own apps needing a token").locator("..")).toContainText("2");
  // The mock is days after acted was first recorded: the week's figures say what they leave out.
  await expect(page.getByText(/^This week's usage leaves out [\d,]+ older events/)).toBeVisible();

  // The funnel: four steps, the biggest drop marked.
  const funnel = card(page, "Where outside users drop off").getByRole("list", { name: "Outside users at each step" });
  await expect(funnel.getByRole("listitem")).toHaveCount(4);
  await expect(funnel.getByText("biggest drop")).toHaveCount(1);

  // Sign-ups: 30 days, or 90; a tooltip on hover; a table view.
  const signups = card(page, "Sign-ups by day");
  await expect(signups.getByRole("img", { name: /in 30 days$/ })).toBeVisible();
  await signups.getByRole("button", { name: "90 days" }).click();
  await expect(signups.getByRole("img", { name: /in 90 days$/ })).toBeVisible();
  await expect(signups.getByRole("button", { name: "90 days" })).toHaveAttribute("aria-pressed", "true");
  await signups.getByRole("img").hover({ position: { x: 300, y: 100 } });
  await expect(signups.getByRole("tooltip")).toContainText("discord-page");
  await signups.getByText("Table view").click();
  await expect(signups.getByRole("columnheader", { name: "Total" })).toBeVisible();

  // Activity: 7 days of hourly columns by default, of times bots were used, their AI's work apart; what they saw but
  // didn't act on, on a switch; days past a week.
  const activity = card(page, "Bot activity");
  await expect(activity.getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await expect(activity.getByRole("img", { name: /per hour: [\d,]+ times used, [\d,]+ failed$/ })).toBeVisible();
  await expect(activity.getByText(/hour \(your time\)/)).toBeVisible();
  await expect(activity.getByRole("list", { name: "Legend" })).toContainText("Commands and buttons");
  await expect(activity.getByRole("list", { name: "Legend" })).toContainText("AI working");
  // Work bots did without posting is use, a layer of its own, said in plain words.
  await expect(activity.getByRole("list", { name: "Legend" })).toContainText("Worked quietly");
  await expect(activity.getByText(/worked quietly \(saved data, called an outside service or used AI without posting\)/)).toBeVisible();
  await activity.getByText("Show events bots saw but didn't act on").click();
  await expect(activity.getByRole("img", { name: /failed, [\d,]+ saw but didn't act$/ })).toBeVisible();
  await activity.getByRole("button", { name: "90 days" }).click();
  await expect(activity.getByRole("img", { name: /per day: .* saw but didn't act$/ })).toBeVisible();
  await expect(activity.getByText(/day \(UTC days\)/)).toBeVisible();
  await expect(activity.getByText(/older events aren't shown/)).toBeVisible();

  // Health: findings (open first), nodes, spend against the cap, the last deploy.
  const findings = card(page, "Watcher findings");
  await expect(findings.getByRole("listitem")).toHaveCount(3);
  await expect(findings.getByRole("listitem").first()).toContainText("need a new token");
  await expect(findings.getByRole("listitem").first()).toContainText("user fault");
  await expect(findings.getByText("platform fault", { exact: true })).toBeVisible();
  await expect(findings.getByText("resolved", { exact: true })).toBeVisible();
  await expect(card(page, "Nodes").getByRole("listitem")).toHaveCount(2);
  await expect(page.getByRole("meter", { name: "camelRun spend of this month's cap" })).toHaveAttribute("aria-valuenow", "52");
  await expect(page.getByText("d751562").first()).toBeVisible();

  // The accounts: outside only until asked; search; sort.
  const users = page.getByRole("table", { name: "Accounts" });
  await expect(users.getByRole("row")).toHaveCount(19);
  await page.getByText("Show team accounts").click();
  await expect(users.getByRole("row")).toHaveCount(21);
  await expect(users.getByRole("row", { name: /Rowan team/ })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search users or apps" }).fill("needs_token");
  await expect(users.getByRole("row")).toHaveCount(3);
  await page.getByRole("searchbox", { name: "Search users or apps" }).fill("");
  const events = users.getByRole("columnheader", { name: "Used 7d" });
  await events.getByRole("button").click();
  await expect(events).toHaveAttribute("aria-sort", "descending");
  await expect(users.getByRole("row").nth(1)).toContainText("Rowan");
  await events.getByRole("button").click();
  await expect(events).toHaveAttribute("aria-sort", "ascending");

  const bots = page.getByRole("table", { name: "Bots" });
  await expect(bots.getByText("team-test")).toHaveCount(0);
  await page.getByText("Show team bots").click();
  await expect(bots.getByText("team-test")).toBeVisible();
  await page.getByRole("searchbox", { name: "Search bots or owners" }).fill("own app");
  await expect(bots.getByRole("row").nth(1)).toContainText("own app:");
});

test("the team reaches it from the account menu; nobody else sees it there", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockOps=team");
  const icons = () => page.locator('link[rel="icon"]').evaluateAll((links) => links.map((link) => link.getAttribute("href")));
  const appIcons = await icons();
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await page.getByRole("menuitem", { name: "Team dashboard" }).click();
  await expect(page).toHaveURL(/\/ops$/);
  await expect(page.getByRole("heading", { level: 1, name: "camelBots usage" })).toBeVisible();
  // Kept open in a tab: an amber icon, and "Ops" first. Leaving it, the app's own again.
  await expect(page).toHaveTitle("Ops · Camel");
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute("href", "/favicon-ops.svg");
  await expect(page.locator('link[rel="icon"][sizes="32x32"]')).toHaveAttribute("href", "/favicon-32-ops.png");
  await page.getByRole("link", { name: "Camel", exact: true }).click();
  await expect(page).toHaveTitle("Camel");
  await expect.poll(icons).toEqual(appIcons);

  await page.goto("/?mock=seeded&fast");
  await page.getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Team dashboard" })).toHaveCount(0);
});

test("anyone off the team: a plain word, and no data", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast");
  await expect(page.getByRole("heading", { name: "This page is for the camelBots team" })).toBeVisible();
  await expect(page.getByText("camelBots usage")).toHaveCount(0);
  await expect(page.getByRole("table")).toHaveCount(0);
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
  await expect(page.getByRole("heading", { level: 1, name: "camelBots usage" })).toBeVisible();
});

test("a tool that fails says so in its card, with Try again; loading shows placeholders", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=fail");
  await expect(card(page, "Bots").getByRole("alert")).toContainText("Failed to load");
  await expect(card(page, "Sign-ups by day").getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByText("Failed to load").first()).toBeVisible();

  await page.goto("/ops?mock=seeded&fast&mockOps=slow");
  await expect(card(page, "Bots").getByLabel("Loading")).toBeVisible();
  await expect(page.getByRole("table", { name: "Bots" })).toBeVisible({ timeout: 10_000 });
});
