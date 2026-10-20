import { expect, test, type Page } from "@playwright/test";

/**
 * The camelAI community card (lib/community-card.ts) on the page of someone's first bot to go live: in the page with
 * the other notices, for the shown bucket only; Join or × closes it for good. What the page told the server is in the
 * mock's state (`community.actions`).
 */

const card = (page: Page) => page.getByRole("region", { name: "Your bot is live 🎉" });
const told = (page: Page) => page.evaluate(() => (JSON.parse(sessionStorage.getItem("camel-bots:mock") ?? "{}") as { community?: { actions: string[] } }).community?.actions ?? []);
const shot = process.env.COMMUNITY_SHOTS;

test("shown: on the first live bot's page, under its header, not on another bot's; × closes it for good", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&mockCommunity=shown&fast");
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText("Show it off in #showcase, get help, and swap ideas with other builders on the camelAI Discord.");
  const join = card(page).getByRole("link", { name: "Join the camelAI Discord" });
  await expect(join).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect(join).toHaveAttribute("target", "_blank");
  // In the page's flow, below the bot's own header and its Build button; the header's buttons stay clear.
  const build = await page.getByRole("button", { name: "Build mochi in the chat" }).boundingBox();
  const box = (await card(page).boundingBox())!;
  expect(box.y).toBeGreaterThan(build!.y + build!.height);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  if (shot) await page.screenshot({ path: `${shot}/community-card-desktop.png` });
  await expect.poll(() => told(page)).toEqual(["eligible", "shown"]);

  // Not on another bot's page.
  await page.goto("/bots/bot_penny?fast");
  await expect(page.getByRole("heading", { level: 2, name: "penny" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);

  await page.goto("/bots/bot_mochi?fast");
  await card(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toEqual(["eligible", "shown", "eligible", "shown", "dismissed"]);
  await page.reload();
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

test("Join opens the invite in a new tab and closes the card for good", async ({ page, context }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&mockCommunity=shown&fast");
  // The invite's tab goes nowhere in the test.
  await context.route("https://discord.gg/**", (route) => route.fulfill({ body: "camelAI" }));
  const [tab] = await Promise.all([context.waitForEvent("page"), card(page).getByRole("link", { name: "Join the camelAI Discord" }).click()]);
  expect(tab.url()).toBe("https://discord.gg/7aMc7s9V3h");
  await expect(card(page)).toHaveCount(0);
  await expect.poll(() => told(page)).toContain("join_clicked");
  // Again, without the address that seeds it.
  await page.goto("/bots/bot_mochi?fast");
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

test("holdout: no card, but the page says they were eligible", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&mockCommunity=holdout&fast");
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect.poll(() => told(page)).toEqual(["eligible"]);
  await expect(card(page)).toHaveCount(0);
});

test("no card without one: the seeded account has none", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 2, name: "mochi" })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});
