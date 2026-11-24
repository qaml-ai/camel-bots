import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

/**
 * camel-builder's links to places on a bot's page (src/shared/bot-page-places.ts): a pill in the chat, and the bot page
 * arriving at that place. The mock's `?mockBuilderReply=` gives the chat a reply written the way camel-builder writes it.
 */

const SHOTS = process.env.SHOTS_DIR;
const SIZES = [{ name: "1920", width: 1920, height: 1080 }, { name: "375", width: 375, height: 812 }];

const link = (origin: string, words: string, query: string, bot = "bot_mochi") => `[${words}](${origin}/bots/${bot}${query})`;
const reply = (origin: string) =>
  [
    `You can change that in ${link(origin, "Safety limits", "?tab=settings&open=safety")}.`,
    `To let friends add it, open ${link(origin, "Share", "?tab=share")}, or open ${link(origin, "mochi", "")} itself.`,
    `Turn the switch on ${link(origin, "here", "?tab=settings&open=config")} too.`,
    `This one is gone: ${link(origin, "Safety limits", "?tab=settings&open=safety", "bot_nope")}.`,
  ].join("\n\n");

const chat = async (page: Page, origin: string, extra = "") => {
  await page.goto(`/?mock=seeded&fast&mockBuilderReply=${encodeURIComponent(reply(origin))}${extra}`);
  await expect(page.getByRole("link", { name: "mochi's Safety limits" })).toBeVisible();
};
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

test("a Safety limits pill opens the window, clears open from the address, and leaves Settings selected on close", { tag: "@smoke" }, async ({ page, baseURL }) => {
  await chat(page, baseURL!);
  await page.getByRole("link", { name: "mochi's Safety limits" }).click();
  const window = page.getByRole("dialog", { name: "Safety limits" });
  await expect(window).toBeVisible();
  const settings = (url: URL) => url.pathname === "/bots/bot_mochi" && url.searchParams.get("tab") === "settings" && !url.searchParams.has("open");
  await expect(page).toHaveURL(settings);
  await window.getByRole("button", { name: "Close window" }).click();
  await expect(window).toBeHidden();
  await expect(page.getByRole("tab", { name: "Settings", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page).toHaveURL(settings);
});

test.describe("screenshots", () => {
  test.skip(!SHOTS, "SHOTS_DIR is not set");
  for (const size of SIZES) {
    test.describe(size.name, () => {
      test.use({ viewport: { width: size.width, height: size.height } });
      test.beforeAll(() => mkdirSync(SHOTS!, { recursive: true }));

      test(`chat ${size.name}`, async ({ page, baseURL }) => {
        await chat(page, baseURL!);
        await expect(page.getByText("This one is gone:")).toBeVisible();
        await expect(page.getByRole("link", { name: "mochi's Share" })).toBeVisible();
        await expect(page.getByRole("link", { name: "here" })).toBeVisible();
        await expect(page.getByRole("link", { name: "mochi", exact: true })).toBeVisible();
        await page.getByRole("link", { name: "mochi's Safety limits" }).scrollIntoViewIfNeeded();
        await shot(page, `a-chat-pills-${size.name}`);
        await page.getByRole("link", { name: "mochi's Share" }).hover();
        await shot(page, `a-chat-pill-hover-${size.name}`);
        await page.mouse.move(0, 0);
        await page.getByRole("link", { name: "mochi's Safety limits" }).focus();
        await page.keyboard.press("Tab");
        await page.keyboard.press("Shift+Tab");
        await expect(page.getByRole("link", { name: "mochi's Safety limits" })).toBeFocused();
        await shot(page, `a-chat-pill-focus-${size.name}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });

      test(`places ${size.name}`, async ({ page }) => {
        const open = async (query: string, extra = "") => page.goto(`/bots/bot_mochi?${query}&mock=seeded&fast${extra}`);
        await open("tab=settings&open=safety");
        await expect(page.getByRole("dialog", { name: "Safety limits" })).toBeVisible();
        await shot(page, `b-safety-${size.name}`);

        await open("tab=settings&open=config");
        await expect(page.getByRole("dialog", { name: "Configuration" })).toBeVisible();
        await shot(page, `c-config-${size.name}`);

        await open("tab=settings&open=secrets", "&mockSecrets");
        await expect(page.locator("#secrets")).toBeInViewport();
        await page.screenshot({ path: `${SHOTS}/d-secrets-flash-${size.name}.png` });

        await open("tab=editors&open=add-editor");
        await expect(page.getByRole("dialog", { name: "Add an editor" })).toBeVisible();
        await shot(page, `e-add-editor-${size.name}`);

        await open("tab=settings&open=webhooks", "&mockShared=bot_mochi&mockRole=collaborator");
        await expect(page.getByText(/Only .*owner can open/)).toBeVisible();
        await shot(page, `f-editor-owner-only-${size.name}`);
      });
    });
  }
});

const CARDS: Array<{ name: string; tool: string; args: Record<string, unknown> }> = [
  { name: "invite", tool: "invite_editor", args: { bot: "bot_mochi", username: "leo" } },
  { name: "remove-secret", tool: "remove_bot_secret", args: { bot: "bot_mochi", name: "STRIPE_KEY" } },
  { name: "turn-off", tool: "turn_off_public_link", args: { bot: "bot_mochi" } },
  { name: "turn-off-leave", tool: "turn_off_public_link", args: { bot: "bot_mochi", leaveServers: true } },
];
const mixed = (origin: string) =>
  [
    `Change it in ${link(origin, "Safety limits", "?tab=settings&open=safety")}, watch it on ${link(origin, "Dashboard", "?tab=dashboard")}, or flip the switch ${link(origin, "here", "?tab=settings&open=config")}.`,
    `Or start fresh: [a new bot](${origin}/new?prompt=x).`,
  ].join("\n\n");

test.describe("screenshots 3", () => {
  test.skip(!SHOTS, "SHOTS_DIR is not set");
  for (const size of SIZES) {
    test.describe(`s3 ${size.name}`, () => {
      test.use({ viewport: { width: size.width, height: size.height } });
      test.beforeAll(() => mkdirSync(SHOTS!, { recursive: true }));

      for (const card of CARDS) {
        test(`card ${card.name} ${size.name}`, async ({ page }) => {
          await page.goto(`/?mock=seeded&fast&mockApproval=${card.tool}&mockArgs=${encodeURIComponent(JSON.stringify(card.args))}`);
          const button = page.getByRole("button", { name: /Create link|Remove it|Turn off/ }).first();
          await expect(button).toBeVisible();
          await button.scrollIntoViewIfNeeded();
          await shot(page, `g-card-${card.name}-${size.name}`);
          await button.focus();
          await page.keyboard.press("Tab");
          await page.keyboard.press("Shift+Tab");
          await shot(page, `g-card-${card.name}-focus-${size.name}`);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
          if (card.name === "invite") {
            await button.click();
            await page.waitForTimeout(1200);
            await shot(page, `g-card-${card.name}-done-${size.name}`);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
          }
        });
      }

      test(`stop ${size.name}`, async ({ page }) => {
        await page.goto("/bots/bot_mochi?tab=settings&open=safety&stop=members&mock=seeded&fast");
        await expect(page.getByRole("dialog", { name: "Safety limits" })).toBeVisible();
        await shot(page, `h-safety-stop-${size.name}`);
        await page.waitForTimeout(1500);
        await shot(page, `h-safety-stop-later-${size.name}`);
      });

      test(`mixed links ${size.name}`, async ({ page, baseURL }) => {
        await page.goto(`/?mock=seeded&fast&mockBuilderReply=${encodeURIComponent(mixed(baseURL!))}`);
        await expect(page.getByRole("link", { name: "a new bot" })).toBeVisible();
        const hrefs = await page.getByRole("link").evaluateAll((els) => els.map((e) => `${e.textContent}|${e.getAttribute("href")}|${e.className}`));
        console.log(JSON.stringify(hrefs, null, 1));
        await page.getByRole("link", { name: "a new bot" }).scrollIntoViewIfNeeded();
        await shot(page, `i-mixed-${size.name}`);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });
    });
  }
});
