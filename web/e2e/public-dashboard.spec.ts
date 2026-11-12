import { expect, test, type Page } from "@playwright/test";
import { TERMS_VERSION } from "../../src/shared/legal";

/**
 * A bot's dashboard for the people in its servers (src/pages/public-dashboard-page.tsx), from its public page
 * (`/b/demo` is mochi's in mock mode): the way there, signing in from it, a member's and a manager's view, the server
 * menu, someone in no server with it, its owner, and Discord not answering. `?mockPublicViewer` says who is looking
 * (src/api/mock/public-links.ts); a fresh page is signed out, `?mock=seeded` signed in as Rowan.
 */

const signedIn = (extra = "") => `/b/demo/dashboard?mock=seeded&fast${extra}`;
const pages = (page: Page) => page.getByRole("navigation", { name: "Pages" });
const server = (page: Page) => page.getByRole("group", { name: "Server" });

test("The About page's quiet line opens it for a signed-in member; signed out, with no pages for them, or with pages off, there is no line", async ({ page }) => {
  await page.goto("/b/demo?mock=seeded&fast");
  // The note on adding it says who it's for first; the line about the dashboard is apart from it.
  await expect(page.getByText("To add mochi, you need the Manage Server permission. Discord will show the name camelBot. That's normal, mochi runs on it. Then you pick a channel.")).toBeVisible();
  const line = page.getByText("In a server with mochi? Open your dashboard.", { exact: true });
  await expect(line).toBeVisible();
  // On a computer the question over the phone's button is not shown.
  await expect(page.getByText("In a server with mochi?", { exact: true })).toBeHidden();
  await page.getByRole("link", { name: "Open your dashboard" }).click();
  await expect(page).toHaveURL(/\/b\/demo\/dashboard$/);
  await expect(pages(page).getByRole("button", { name: "Leaderboard" })).toBeVisible();

  // Signed out: nothing about it, and no sign-in prompt.
  await page.goto("/b/demo?fast&mockSignedOut");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("In a server with mochi?")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(0);
  await expect(page).toHaveURL(/\/b\/demo\?/);

  // Signed in with no server shared: no line.
  await page.goto("/b/demo?mock=seeded&fast&mockPublicViewer=none");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("In a server with mochi?")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(0);

  // Its owner: the line.
  await page.goto("/b/demo?mock=seeded&fast&mockPublicViewer=owner");
  await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(1);

  // Discord not answering: nothing shown on the About page.
  await page.goto("/b/demo?mock=seeded&fast&mockPublicViewer=fail");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(0);

  await page.goto("/b/demo?mock=seeded&fast&mockPublicPages=off");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("In a server with mochi?")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open your dashboard" })).toHaveCount(0);
});

test("Signed out: the bot's card, what we see of them above the Terms line, and Sign in comes back to this address saying where it came from", async ({ page }) => {
  await page.goto("/b/demo/dashboard?fast");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("Sign in to see mochi's pages for your server.")).toBeVisible();
  const sees = page.getByText("We see your Discord name, picture, email and which servers you're in. We can't read your messages or post as you.");
  const terms = page.getByText("By signing in, you agree to our");
  await expect(sees).toBeVisible();
  await expect(terms).toBeVisible();
  expect((await sees.boundingBox())!.y).toBeLessThan((await terms.boundingBox())!.y);
  await expect(page).toHaveTitle("mochi's dashboard");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  // Back here, signed in: the server it shares with mochi.
  await expect(pages(page).getByRole("button", { name: "Leaderboard" })).toBeVisible();
  // (The mock writes the address back as URLSearchParams does: `?fast=`.)
  await expect(page).toHaveURL(/\/b\/demo\/dashboard\?fast=?$/);
  expect(await page.evaluate(() => sessionStorage.getItem("camel-bots:mock:sign-in")))
    .toBe(`/auth/discord?next=${encodeURIComponent("/b/demo/dashboard?fast")}&ref=dash-demo&agree=${encodeURIComponent(TERMS_VERSION)}`);
});

test("A member of a server that added it through its link: the About line, then a member page with no Settings and no bot id", async ({ page }) => {
  await page.goto(`/b/demo?mock=seeded&fast&mockPublicViewer=other-member`);
  await expect(page.getByText("In a server with mochi? Open your dashboard.", { exact: true })).toBeVisible();
  await page.goto(signedIn("&mockPublicViewer=other-member"));
  await expect(server(page)).toHaveText(/^CCCozy Corner$/);
  await expect(page.getByText("Member", { exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Manage" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(page.getByLabel("Greeting")).toHaveCount(0);
  expect(await page.content()).not.toContain("bot_mochi");
});

test("A manager of a server that isn't its maker's, on a bot with one database: only its Settings, no pages of its own, and no data or calls", async ({ page }) => {
  await page.goto(signedIn("&mockPublicViewer=other-admin"));
  await expect(server(page)).toHaveText(/^DGDice Goblins$/);
  await expect(page.getByText("Admin", { exact: true })).toBeVisible();
  // Its own pages (the leaderboard, the tickets) are not there; the generated Settings page is.
  await expect(pages(page).getByRole("button", { name: "Leaderboard" })).toHaveCount(0);
  await expect(pages(page).getByRole("button", { name: "Tickets" })).toHaveCount(0);
  await expect(page.getByLabel("Greeting", { exact: true })).toBeVisible();
  // Asked for anyway, its data and calls are refused, as the server does (403 page_forbidden).
  const refused = await page.evaluate(async () => {
    const { api } = window as unknown as { api: { botPageData(id: string, request: unknown): Promise<unknown>; botPageCall(id: string, request: unknown): Promise<unknown> } };
    const scope = { code: "demo", guild: "900000000000000002", preview: false, version: 1 };
    const data = await api.botPageData("bot_mochi", { ...scope, fetches: [{ name: "top", args: {} }] });
    const call = await api.botPageCall("bot_mochi", { ...scope, id: "c1", method: "resetWeek", args: {} }).catch((error: { status: number; code: string }) => ({ status: error.status, code: error.code }));
    return { data, call };
  });
  expect(refused.data).toMatchObject([{ ok: false, error: { status: 403, code: "page_forbidden" } }]);
  expect(refused.call).toEqual({ status: 403, code: "page_forbidden" });
});

test("A member: their one server's name with no menu, the pages for everyone without a heading, no Edit, and no bot id", async ({ page }) => {
  await page.goto(signedIn());
  const nav = pages(page);
  await expect(nav.getByRole("button", { name: "Leaderboard" })).toHaveAttribute("aria-current", "page");
  await expect(nav.getByRole("button")).toHaveCount(1);
  await expect(nav.getByRole("heading")).toHaveCount(0);
  await expect(page.getByText("For admins")).toHaveCount(0);
  // Its picture's letters, then its name.
  await expect(server(page)).toHaveText(/^DGDice Goblins$/);
  await expect(server(page).getByRole("button")).toHaveCount(0);
  await expect(page.getByText("Rowan", { exact: true })).toBeVisible();
  await expect(page.getByText("Member", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);
  await expect(page.getByRole("cell", { name: "@mika" })).toBeVisible();
  // A member's page has nothing of a manager's: no Manage tab, no Settings.
  await expect(page.getByRole("tab", { name: "Manage" })).toHaveCount(0);
  await expect(page.getByLabel("Greeting")).toHaveCount(0);
  expect(await page.content()).not.toContain("bot_mochi");
  expect(page.url()).not.toContain("bot_mochi");

  // The bot's page is the way back, never the page open.
  await expect(nav.getByRole("link", { name: "mochi's page" })).not.toHaveAttribute("aria-current", "page");
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
  await nav.getByRole("link", { name: "mochi's page" }).click();
  await expect(page).toHaveURL(/\/b\/demo$/);
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
});

test("Two servers: the menu holds both and puts the one picked in the address; its manager gets admin pages and Settings", async ({ page }) => {
  await page.goto(signedIn("&mockPublicViewer=two"));
  // The first by name, where they are a member.
  const pick = server(page).getByRole("button");
  await expect(pick).toHaveText(/Cozy Corner$/);
  await expect(page.getByText("Member", { exact: true })).toBeVisible();
  await expect(pages(page).getByRole("button")).toHaveText(["Leaderboard"]);
  await pick.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitemradio")).toHaveText([/Cozy Corner$/, /Dice Goblins$/]);
  await expect(menu.getByText("Add mochi")).toHaveCount(0);
  await menu.getByRole("menuitemradio", { name: "Dice Goblins" }).click();
  await expect(page).toHaveURL(/[?&]server=900000000000000002(&|$)/);
  await expect(pick).toHaveText(/Dice Goblins$/);
  await expect(page.getByText("Admin", { exact: true })).toBeVisible();
  await expect(pages(page).getByRole("heading", { name: "For admins" })).toBeVisible();
  // The leaderboard's Manage tab, with the bot's Settings for this server.
  await page.getByRole("tab", { name: "Manage" }).click();
  await expect(page.getByRole("button", { name: "Reset this week" })).toBeVisible();
  await expect(page.getByLabel("Greeting", { exact: true })).toBeVisible();
  await pages(page).getByRole("button", { name: "Tickets" }).click();
  await expect(page).toHaveURL(/[?&]page=tickets(&|$)/);
  await expect(page.getByRole("heading", { name: "Tickets", exact: true })).toBeVisible();
  // The address opens both again.
  await page.goto(signedIn("&mockPublicViewer=two&server=900000000000000002&page=tickets"));
  await expect(pick).toHaveText(/Dice Goblins$/);
  await expect(pages(page).getByRole("button", { name: "Tickets" })).toHaveAttribute("aria-current", "page");
});

test("Sign out stays here: the sign-in card, its button focused", async ({ page }) => {
  await page.goto(signedIn());
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("Sign in to see mochi's pages for your server.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeFocused();
  await expect(page).toHaveURL(/\/b\/demo\/dashboard/);
});

test("In no server with it: the bot's card says so and how to try another account, then Back or Sign out", async ({ page }) => {
  await page.goto(signedIn("&mockPublicViewer=none"));
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("No pages for you here yet", { exact: true })).toBeVisible();
  await expect(page.getByText("You're signed in as Rowan. If you have another Discord account, sign out and try that one.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to mochi" })).toHaveAttribute("href", "/b/demo");
  await expect(page.getByRole("link", { name: "Back to mochi" })).not.toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeFocused();
});

test("Its owner goes to their own full view", async ({ page }) => {
  await page.goto(signedIn("&mockPublicViewer=owner&server=900000000000000002"));
  await expect(page).toHaveURL(/\/bots\/bot_mochi\/dashboard\?server=900000000000000002$/);
  await expect(pages(page).getByRole("button", { name: "Leaderboard" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
});

test("A member with no page in their server: the pages' own empty card, and nothing set apart above the way back", async ({ page }) => {
  // quizzy has only its Settings page, which is the admins'.
  await page.goto("/b/k3j9x0qz2m/dashboard?mock=seeded&fast&mockPublic=quizzy");
  await expect(page.getByText("quizzy has nothing for you here yet.")).toBeVisible();
  const nav = pages(page);
  await expect(nav.getByRole("button")).toHaveCount(0);
  await expect(nav.getByRole("link", { name: "quizzy's page" })).toBeVisible();
  const rule = await nav.locator(".dash-nav-end").evaluate(end => getComputedStyle(end, "::before").display);
  expect(rule).toBe("none");
});

test("Discord refused their sign-in: the sign-in card again with Sign in again, never a card that keeps loading", async ({ page }) => {
  // Taken back in Discord (401: the app ends the session, and the signed-out card says "Sign in again"), and an account
  // that signed in without Discord (403 discord_required: the same card over the session it has).
  for (const viewer of ["refused", "password"]) {
    await page.goto(signedIn(`&mockPublicViewer=${viewer}`));
    await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
    await expect(page.getByText("Sign in to see mochi's pages for your server.")).toBeVisible();
    await expect(page.getByText("By signing in, you agree to our")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with Discord" })).toHaveCount(0);
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  }
  await page.getByRole("button", { name: "Sign in again" }).click();
  // The same Discord sign-in: back to this address, saying where it came from.
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("camel-bots:mock:sign-in")).catch(() => null))
    .toContain(`?next=${encodeURIComponent("/b/demo/dashboard?")}`);
  const started = (await page.evaluate(() => sessionStorage.getItem("camel-bots:mock:sign-in")))!;
  expect(started).toContain("&ref=dash-demo&agree=");
  await expect(page.getByRole("button", { name: "Sign in again" })).toBeVisible();
});

test("Discord not answering, pages off, and a link that stopped working each get their card", async ({ page }) => {
  await page.goto(signedIn("&mockPublicViewer=fail"));
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("Couldn't check your servers", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("Discord didn't answer. Try again in a moment.");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to mochi" })).toHaveAttribute("href", "/b/demo");

  await page.goto(signedIn("&mockPublicPages=off"));
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("mochi has nothing for you here yet.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to mochi" })).toBeVisible();

  for (const address of ["/b/gone/dashboard?mock=seeded&fast", "/b/gone/dashboard?fast"]) {
    await page.goto(address);
    await expect(page.getByRole("heading", { name: "This link doesn't work anymore" })).toBeVisible();
  }
});
