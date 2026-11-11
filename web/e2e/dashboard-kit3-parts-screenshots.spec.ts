import { expect, type Page, test } from "@playwright/test";

/**
 * Kit 3's parts (docs/design/pages.md, Kit 3) on the mock's kit 3 pages (`?mockPages=kit3`, api/mock/pages-kit3.ts):
 * donut and stacked charts, date axes, icons, units, cards, folds (closed and open, a FAQ, a log that loads when it
 * opens) and Discord message previews, at full size and in the builder chat's dashboard window. Dark at 1920, 1440,
 * 1100 and 390; French and Japanese at 1440 and 390; one light shot. Into SHOTS_DIR as k3-<shot>-<width>[-<lang>].png.
 * Run with `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-kit3-parts-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const shot = (page: Page, name: string) => page.screenshot({ path: `${DIR}/${name}.png`, fullPage: false, animations: "disabled" });
/** A viewport tall enough for the whole page, which scrolls inside the dashboard's frame. */
const tall = (width: number) => (width < 600 ? 6400 : width < 1200 ? 4200 : 3600);
const dashboard = (page: string, extra = "") => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit3&page=${page}${extra}`;

// Pictures go through the page's image proxy, which the mock has no server for: here it answers with Discord's own
// file (people's default avatars), so the shots show what a viewer sees. Anything else, or no network: not found.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/pages/img?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("u");
    if (!target?.startsWith("https://cdn.discordapp.com/")) return route.fulfill({ status: 404 });
    try { await route.fulfill({ response: await route.fetch({ url: target }) }); } catch { await route.fulfill({ status: 502 }); }
  });
});

for (const width of [1920, 1440, 1100, 390]) {
  test(`kit 3 parts at full size ${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });

    // The Server page as it opens: tiles with icons and units, the donut and the stacked bars, the cards, the folds shut.
    await page.goto(dashboard("kit3-server"));
    await expect(page.getByRole("img", { name: "Members by role" })).toBeVisible();
    await expect(page.getByText("Curse of Strahd, session 14")).toBeVisible();
    await shot(page, `k3-01-server-top-${width}`);
    await page.setViewportSize({ width, height: tall(width) });
    await expect(page.getByRole("img", { name: "Members, last 30 days" })).toBeVisible();
    await shot(page, `k3-02-server-whole-${width}`);
    await page.getByRole("button", { name: "Server rules", exact: true }).click();
    await page.getByRole("button", { name: "How do I join a game night?", exact: true }).click();
    await page.getByRole("button", { name: "Moderation log", exact: true }).click();
    await expect(page.getByRole("cell", { name: "Moderator Fern" }).first()).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, `k3-03-server-open-${width}`);
    // Each part on its own, at its real size.
    const part = (locator: ReturnType<Page["locator"]>, name: string) => locator.screenshot({ path: `${DIR}/k3-20-${name}-${width}.png`, animations: "disabled" });
    await part(page.locator(".dash-stats").first(), "stats");
    await part(page.locator(".dash-card").filter({ has: page.getByRole("img", { name: "Members by role" }) }), "donut");
    await part(page.locator(".dash-card").filter({ has: page.getByRole("img", { name: "Messages by channel" }) }), "stacked");
    await part(page.locator(".dash-card").filter({ has: page.getByRole("img", { name: "Members, last 30 days" }) }), "line");
    await part(page.locator(".dash-stack").filter({ hasText: "Game nights this week" }), "cards");
    await part(page.locator(".dash-stack").filter({ hasText: "Name a tavern" }), "shop");
    await part(page.locator(".dash-card").filter({ hasText: "Running giveaways" }), "giveaways");
    await part(page.locator(".dash-fold").filter({ hasText: "Server rules" }), "fold-rules");
    await part(page.locator(".dash-card").filter({ hasText: "Questions people ask" }), "faq");
    await part(page.locator(".dash-fold").filter({ hasText: "Moderation log" }), "log");
    // `<Text quote spoiler>`: hidden, then the first pressed.
    const flagged = page.locator(".dash-card").filter({ hasText: "Flagged for review" });
    await part(flagged, "flagged");
    await flagged.getByRole("button", { name: "Spoiler" }).first().click();
    await part(flagged, "flagged-shown");
    // Pointing at the legend's second line lights its slice, dims the others, and puts its number in the middle.
    await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
    const donut = page.locator(".dash-card").filter({ has: page.getByRole("img", { name: "Members by role" }) });
    await donut.evaluate(card => card.scrollIntoView({ block: "center" }));
    await donut.locator(".dash-donut-key").nth(1).hover();
    await expect(donut.locator(".dash-donut")).toHaveClass(/is-lit/);
    await shot(page, `k3-04-donut-hover-${width}`);
    await part(donut, "donut-hover");

    // The Welcome page: messages as Discord draws them.
    await page.goto(dashboard("kit3-welcome"));
    await expect(page.getByRole("article", { name: "Message from mochi" }).first()).toBeVisible();
    await shot(page, `k3-05-welcome-top-${width}`);
    await page.setViewportSize({ width, height: tall(width) });
    await expect(page.getByText("Weekly recap")).toBeVisible();
    await shot(page, `k3-06-welcome-whole-${width}`);
    const messages = page.getByRole("article", { name: "Message from mochi" });
    for (const [at, name] of [[0, "welcome"], [1, "guide"], [2, "panel"], [3, "level"], [5, "posts"]] as const) {
      await messages.nth(at).screenshot({ path: `${DIR}/k3-21-message-${name}-${width}.png`, animations: "disabled" });
    }
    // A spoiler pressed shows its words.
    await page.getByRole("button", { name: "Spoiler" }).first().click();
    await shot(page, `k3-07-welcome-spoiler-${width}`);
  });
}

for (const [lang, width] of [["fr", 1440], ["ja", 1440], ["fr", 390], ["ja", 390]] as const) {
  test(`kit 3 parts in ${lang} ${width}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height: tall(width) });
    await page.goto(dashboard("kit3-server", `&lang=${lang}`));
    await expect(page.getByRole("img", { name: "Members by role" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", lang);
    await page.getByRole("button", { name: "Server rules", exact: true }).click();
    await page.getByRole("button", { name: "Moderation log", exact: true }).click();
    await expect(page.getByRole("cell", { name: "Moderator Fern" }).first()).toBeVisible();
    await page.waitForTimeout(400);
    await shot(page, `k3-08-server-${width}-${lang}`);
    await page.goto(dashboard("kit3-welcome", `&lang=${lang}`));
    await expect(page.locator(".dash-dcm").first()).toBeVisible();
    await expect(page.getByText("Weekly recap")).toBeVisible();
    await shot(page, `k3-09-welcome-${width}-${lang}`);
  });
}

test("kit 3 parts in the light theme 1440", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 3600 });
  for (const [name, id] of [["server", "kit3-server"], ["welcome", "kit3-welcome"]] as const) {
    await page.goto(dashboard(id));
    await expect(page.locator(id === "kit3-server" ? ".dash-donut" : ".dash-dcm").first()).toBeVisible();
    // The app is dark only: without its two classes the page shows the light tokens of :root.
    await page.evaluate(() => document.documentElement.classList.remove("dark", "discord"));
    if (id === "kit3-server") {
      await page.getByRole("button", { name: "Server rules", exact: true }).click();
      await page.waitForTimeout(400);
    }
    await shot(page, `k3-10-light-${name}-1440`);
  }
});

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page) => page.getByRole("region", { name: /^mochi's (test channel|dashboard)$/ });

for (const width of [1440, 1100, 390]) {
  test(`kit 3 parts in the builder chat's dashboard window ${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    await page.goto("/?mock=seeded&fast&mockPages=kit3");
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await box(page).fill("@mochi ");
    if (mobile) await page.getByRole("button", { name: "Try mochi in its test channel" }).click();
    const mochi = panel(page);
    await expect(mochi).toBeVisible();
    await mochi.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ }).click();
    const pages = mochi.getByRole("navigation", { name: "Pages" });
    await pages.getByRole("button", { name: /Server/ }).click();
    await expect(mochi.getByRole("img", { name: "Members by role" })).toBeVisible();
    await shot(page, `k3-11-window-server-${width}`);
    // Scrolled inside the window to the charts under the tiles.
    await mochi.getByRole("img", { name: "Messages by channel" }).evaluate(chart => chart.scrollIntoView({ block: "center" }));
    await page.waitForTimeout(200);
    await shot(page, `k3-12-window-charts-${width}`);
    await mochi.getByRole("button", { name: "Server rules", exact: true }).click();
    await mochi.getByRole("button", { name: "How do I join a game night?", exact: true }).click();
    await page.waitForTimeout(400);
    await mochi.getByRole("button", { name: "How do I join a game night?", exact: true }).scrollIntoViewIfNeeded();
    await shot(page, `k3-13-window-folds-${width}`);
    await pages.getByRole("button", { name: /Welcome/ }).click();
    await expect(mochi.getByRole("article", { name: "Message from mochi" }).first()).toBeVisible();
    await shot(page, `k3-14-window-welcome-${width}`);
    for (const [at, name] of [[1, "guide"], [2, "panel"], [3, "level"]] as const) {
      await mochi.getByRole("article", { name: "Message from mochi" }).nth(at).scrollIntoViewIfNeeded();
      await shot(page, `k3-15-window-welcome-${name}-${width}`);
    }
  });
}
