import { expect, test, type Page } from "@playwright/test";

/** The Discord-style UI's shell: the rail and the account menu around the pages, and its sign-in page. */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const icon = (page: Page, name: RegExp | string) => rail(page).getByRole("link", { name });
/** How many times the page asked for the list of bots (the mock counts). */
const botsCalls = (page: Page) => page.evaluate(() => (window as unknown as { mockCalls?: Record<string, number> }).mockCalls?.bots ?? 0);
const item = (page: Page, name: RegExp | string) => rail(page).locator("[data-slot=rail-item]").filter({ has: page.getByRole("link", { name }) });
const pill = (page: Page, name: RegExp | string) => item(page, name).locator("[data-slot=rail-pill]");
const dot = (page: Page, name: RegExp | string) => item(page, name).locator("[data-slot=status-dot]");
const names = (page: Page) => rail(page).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("aria-label")));

test("the rail lists your bots, with a dot only when it means something", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(icon(page, /^penny,/)).toBeVisible();
  expect(await names(page)).toEqual(["camel-builder, make and change your bots", "Your bots' AI", "mochi, Live in #dice-tower", "quizzy, Paused", "penny, Draft", "Make a new bot"]);
  // Language now lives in Settings; the rail only holds the pages and account controls.
  await expect(rail(page).getByRole("combobox")).toHaveCount(0);
  await expect(dot(page, /^mochi,/)).toHaveAttribute("data-dot", "green");
  await expect(dot(page, /^quizzy,/)).toHaveCount(0);
  await expect(dot(page, /^penny,/)).toHaveCount(0);
  await expect(icon(page, /^mochi,/)).toHaveText("🎲");

  // A bot on its own Discord app shows that app's picture, and turns yellow when the app needs a new token.
  await page.goto("/?mock=needs-token&fast");
  await expect(dot(page, /^pebble,/)).toHaveAttribute("data-dot", "yellow");
  await expect(icon(page, "pebble, Needs a new token").locator("img")).toHaveAttribute("src", /^data:image\/svg\+xml/);
  await expect(dot(page, /^mochi,/)).toHaveAttribute("data-dot", "green");
});

test("a bot's icon opens its page, with the pill beside it", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(icon(page, /^camel-builder/)).toHaveAttribute("aria-current", "page");
  await expect(pill(page, /^camel-builder/)).toHaveCSS("height", "40px");

  await icon(page, /^mochi,/).click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi$/);
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
  await expect(icon(page, /^mochi,/)).toHaveAttribute("aria-current", "page");
  await expect(pill(page, /^mochi,/)).toHaveCSS("height", "40px");
  await expect(icon(page, /^camel-builder/)).not.toHaveAttribute("aria-current");
  await page.mouse.move(700, 450);
  await expect(pill(page, /^camel-builder/)).toBeHidden();
  await expect(pill(page, /^quizzy,/)).toBeHidden();

  // Build opens the chat with camel-builder.
  await page.getByRole("button", { name: "Build mochi in the chat" }).click();
  await expect(page).toHaveURL(/\/$/);
  await expect(icon(page, /^camel-builder/)).toHaveAttribute("aria-current", "page");

  await icon(page, /^quizzy,/).click();
  await expect(page).toHaveURL(/\/bots\/bot_quizzy$/);
  await expect(icon(page, /^quizzy,/)).toHaveAttribute("aria-current", "page");
  await expect(icon(page, /^mochi,/)).not.toHaveAttribute("aria-current");
});

test("+ opens a new bot", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await icon(page, "Make a new bot").click();
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(icon(page, "Make a new bot")).toHaveAttribute("aria-current", "page");
  await expect(rail(page)).toBeVisible();
});

test("tooltips show the name on hover and on keyboard focus", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  const tip = (name: string) => page.getByRole("tooltip", { name });
  await icon(page, /^mochi,/).hover();
  await expect(tip("mochi Live in #dice-tower")).toBeVisible();
  // Its label says it already: the tooltip doesn't describe it too, so screen readers don't say it twice.
  await expect(icon(page, /^mochi,/)).toHaveAccessibleName("mochi, Live in #dice-tower");
  await expect(icon(page, /^mochi,/)).not.toHaveAttribute("aria-describedby");
  await page.mouse.move(700, 450);
  await expect(page.getByRole("tooltip")).toHaveCount(0);

  await page.keyboard.press("Tab");
  await expect(icon(page, /^camel-builder/)).toBeFocused();
  await expect(tip("camel-builder Make and change your bots")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(icon(page, "Your bots' AI")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(tip("mochi Live in #dice-tower")).toBeVisible();
  await expect(page.getByRole("tooltip")).toHaveCount(1);
});

test("the bolt owns the ring and card; out bots retain live dots and only AI bots have badges", async ({ page }) => {
  await page.goto("/?mock=pool&fast&mockUsage=moment3");
  const bolt = icon(page, "Your bots' AI");
  await expect(bolt.locator("[data-slot=usage-ring]")).toHaveAttribute("data-state", "credits");
  await expect(icon(page, /^mochi,/).locator("[data-slot=usage-ring]")).toHaveCount(0);
  await expect(dot(page, /^mochi,/)).toHaveAttribute("data-dot", "green");
  await bolt.hover();
  const card = page.getByRole("tooltip");
  await expect(card).toContainText("AI replies stop in about 2h.");
  await expect(card).toContainText("Free AI back in 7h");
  await page.mouse.move(700, 450, { steps: 4 });
  await expect(card).toHaveCount(0);

  await page.goto("/?mock=pool&fast&mockUsage=out");
  await expect(bolt.locator("[data-slot=reset-pill]")).toHaveText("5h");
  await expect(bolt.locator("[data-slot=reset-pill] .lucide-clock")).toBeVisible();
  await expect(dot(page, /^mochi,/)).toHaveAttribute("data-dot", "green");
  await expect(rail(page).locator("[data-slot=ai-off-badge]")).toHaveCount(3);
  await expect(item(page, /^pebble,/).locator("[data-slot=ai-off-badge]")).toHaveCount(0);
  await expect(item(page, /^remindy,/).locator("[data-slot=ai-off-badge]")).toHaveCount(0);
  await bolt.hover();
  await expect(card).toContainText("Your bots are still online, and anything that doesn't use AI still works.");
  await card.getByRole("button", { name: "Buy credits" }).click();
  await expect(page.getByRole("dialog", { name: "Plans & credits" })).toBeVisible();
});

test("the account menu keeps its shape and Buy credits row across the pool moments", async ({ page }) => {
  let first: { width: number; height: number; buyY: number } | undefined;
  for (const moment of ["moment1", "moment2", "moment3", "moment4", "no-credits", "out"]) {
    await page.goto(`/?mock=pool&fast&mockUsage=${moment}`);
    await page.evaluate(() => document.fonts.ready);
    await rail(page).getByRole("button", { name: "Rowan: your account" }).click();
    const menu = page.getByRole("menu");
    const usage = menu.getByRole("group", { name: "Free AI today" });
    await expect(usage.getByRole("listitem")).toHaveCount(2);
    const empty = ["moment4", "no-credits", "out"].includes(moment);
    await expect(usage).toContainText(empty ? "No credits left." : "Shared by camel-builder and your bots. Used only after their free AI runs out.");
    if (empty) {
      const balance = usage.locator("div.rounded-lg.border");
      await expect(balance).toHaveClass(/border-dc-red-soft/);
      await expect(balance.getByText("0", { exact: true })).toHaveClass(/text-dc-red-soft/);
      await expect(balance).not.toHaveClass(/gold/);
    }
    await expect(usage.getByRole("listitem").first()).toContainText("of 60 left");
    if (["moment1", "moment2", "no-credits"].includes(moment)) await expect(usage.getByRole("listitem").nth(1)).toContainText("of 45 left");
    await expect(usage.getByRole("menuitem", { name: "Buy credits" })).toHaveCount(0);
    const buy = menu.getByRole("menuitem", { name: "Buy credits" });
    await expect(buy).toBeVisible();
    await menu.evaluate(async node => { await Promise.all(node.getAnimations().map(animation => animation.finished)); });
    const box = (await menu.boundingBox())!, buyBox = (await buy.boundingBox())!;
    const shape = { width: box.width, height: box.height, buyY: buyBox.y - box.y };
    if (first) expect(shape).toEqual(first); else first = shape;
    await expect(usage).toContainText("Resets in");
    await expect(usage).not.toContainText("Free AI back in");
    await expect(usage).not.toContainText("Free AI refills in");
  }
});

test("the account menu: who you are, closes on Escape, and signs out", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  const avatar = rail(page).getByRole("button", { name: "Rowan: your account" });
  await avatar.click();
  const menu = page.getByRole("menu");
  await expect(menu).toContainText("Rowan");
  await expect(menu).toContainText("rowan@example.com");
  await expect(menu.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
  await expect(menu.getByRole("menuitemcheckbox")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(avatar).toBeFocused();

  // By keyboard: focus lands on the sign-in page's button, not lost on <body> as the menu and the rail go.
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  // Opened by keyboard, its first item has the focus (Settings); Sign out is next. Each move lands a moment
  // after its key (Radix moves the focus in a timeout), so each is waited for.
  await expect(menu.getByRole("menuitem", { name: "Settings", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Camel" })).toBeVisible();
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect(page.getByRole("link", { name: "camelAI Discord" })).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect(rail(page)).toHaveCount(0);
  const signIn = page.getByRole("button", { name: "Sign in with Discord" });
  await expect(signIn).toBeFocused();

  await signIn.click();
  await expect(icon(page, /^mochi,/)).toBeVisible();
});

test("the account menu says Signed in with Discord when there is no email", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockEmail=none");
  await rail(page).getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menu")).toContainText("Signed in with Discord");
  await expect(page.getByRole("menuitem")).toHaveText(["Settings", "Sign out"]);
});

test("the shell doesn't remount the page as it appears: a notice from the address shows once", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&installError=boom");
  await expect(icon(page, /^mochi,/)).toBeVisible();
  const toast = page.getByText("Adding camel bots to a server didn't finish: boom");
  await expect(toast).toHaveCount(1);
  await page.waitForTimeout(500);
  await expect(toast).toHaveCount(1);
});

test("signing in comes back to the page it started from", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/new?mock=new&fast");
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect(page.getByRole("link", { name: "camelAI Discord" })).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  // Under the button, that signing in agrees to the Terms and Privacy Policy (e2e/terms.spec.ts has the rest).
  await expect(page.getByText("By signing in, you agree to our Terms and Privacy Policy.")).toBeVisible();
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page).toHaveURL(/\/new(\?|$)/);
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeVisible();
  await expect(page.getByText("You're signed out.")).toHaveCount(0);
});

test("from a link with a source (the sales site's LOG IN): the usual sign-in page, and the source goes with the sign-in", async ({ page }) => {
  await page.goto("/?mock=new&fast&ref=nav-login");
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  // Still on the address when the button reads it (signInUrl, src/lib/sign-in.ts, sends it to /auth/discord).
  expect(new URL(page.url()).searchParams.get("ref")).toBe("nav-login");
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeVisible();
  expect(new URL(page.url()).searchParams.has("ref")).toBe(false);

  // Signed in, the same link is home as ever.
  await page.goto("/?mock=seeded&fast&ref=nav-login");
  await expect(icon(page, /^mochi,/)).toBeVisible();
  await expect(page.getByText("You're signed out.")).toHaveCount(0);
});

test("signed out, its own sign-in page, with why the last sign-in didn't finish", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast&signinError=signin_cancelled");
  await expect(page.getByRole("heading", { name: "Camel" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "You cancelled on Discord" })).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: /Describe a Discord bot/ })).toHaveCount(0);
  await page.goto("/bots/bot_mochi?fast");
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeVisible();
});

test("back from adding to a server, the bot's page opens Add to Discord inside the shell", async ({ page }) => {
  await page.goto("/bots/bot_penny?mock=seeded&fast&installed=1&guildId=900000000000000001");
  const dialog = page.getByRole("dialog", { name: "Where should penny work?" });
  await expect(dialog.getByRole("status")).toContainText("Cozy Corner");
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page).not.toHaveURL(/installed|guildId/);
  await expect(icon(page, /^penny,/)).toHaveAttribute("aria-current", "page");

  await page.goto("/bots/bot_penny?installError=access_denied&fast");
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("access_denied");
  await page.keyboard.press("Escape");
  await expect(icon(page, /^penny,/)).toHaveAttribute("aria-current", "page");
});

test("when your bots don't load, home says so once and stays, and Try again, there or on the rail, asks again", async ({ page }) => {
  await page.clock.install();
  // The mock's bots list fails (after the app's own two retries) until the pretend server is back.
  await page.goto("/?mock=seeded&fast&mockBots=fail");
  await page.clock.fastForward(5_000);
  const failed = page.getByRole("alert").filter({ hasText: "Your bots didn't load." });
  await expect(failed).toBeVisible();
  const retry = rail(page).getByRole("button", { name: "Your bots didn't load. Try again" });
  await expect(retry).toBeVisible();
  await expect(icon(page, /^mochi,/)).toHaveCount(0);
  // It stays: nothing asks again by itself (no busy screen and home again, each asking).
  const asked = await botsCalls(page);
  await page.clock.fastForward(60_000);
  await expect(failed).toBeVisible();
  expect(await botsCalls(page)).toBe(asked);

  // Its Try again asks once more (with the same retries), keeping the focus, and says when that fails too.
  // (Found by place, not name: its name changes while it tries.)
  const again = page.getByRole("main").getByRole("button");
  await expect(again).toHaveText("Try again");
  await again.click();
  await expect(again).toHaveText("Trying again…");
  await expect(again).toBeFocused();
  await page.clock.fastForward(5_000);
  await expect(page.getByRole("alert").filter({ hasText: "Your bots still didn't load." })).toBeVisible();
  await expect(again).toBeFocused();
  expect(await botsCalls(page)).toBe(asked + 3);

  // The server is back: the rail's Try again loads them, and home shows the chat with camel-builder.
  await page.evaluate(() => window.sessionStorage.setItem("camel-bots:mock:bots-back", "1"));
  await retry.click();
  await expect(icon(page, /^mochi,/)).toBeVisible();
  await expect(retry).toHaveCount(0);
  await expect(page.getByRole("log", { name: "Messages with camel-builder" })).toBeVisible();
  await expect(again).toHaveCount(0);
});

test("an own app's picture that doesn't load shows the bot's emoji instead", async ({ page }) => {
  await page.route("**/mock-avatars/juniper.png", (route) => route.abort());
  await page.goto("/?mock=problems&fast");
  const juniper = icon(page, /^juniper,/);
  await expect(juniper).toHaveText("🌿");
  await expect(juniper.locator("img")).toHaveCount(0);
  // When it does load, it's the picture.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
  await page.unroute("**/mock-avatars/juniper.png");
  await page.route("**/mock-avatars/juniper.png", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.reload();
  await expect(juniper.locator("img")).toHaveAttribute("src", "/mock-avatars/juniper.png");
});
