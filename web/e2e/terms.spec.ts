import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/**
 * Agreeing to the Terms and Privacy Policy: the sign-in page's line under its button (signing in agrees), and the
 * dialog that asks someone signed in who hasn't agreed (`?mockTerms=ask`: an account from before them; `again`, one
 * that agreed to an earlier version).
 */

const TERMS_URL = "https://camelai.com/bot/terms";
const PRIVACY_URL = "https://camelai.com/bot/privacy";
const ASKED = "Please read our Terms of Service and Privacy Policy. To use camelBot, you need to agree to them.";
const CHANGES = "We updated them on October 21. We may now use your chats with camel-builder on the web, and the bot code it writes, to train AI that helps build bots. Never your ChatGPT chats or anything from Discord.";
const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const dialog = (page: Page) => page.getByRole("alertdialog", { name: "Our Terms and Privacy Policy" });
/** The bots the pretend server has, by name. */
const serverNames = (page: Page) =>
  page.evaluate(async () => ((await (window as unknown as MockWindow).api.bots()) as Array<{ name: string }>).map((bot) => bot.name));

test("the sign-in page says signing in agrees to the Terms and Privacy Policy, and its button's sign-in does", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast&mockTerms=ask");
  const line = page.getByText("By signing in, you agree to our Terms and Privacy Policy.");
  await expect(line).toBeVisible();
  for (const [name, href] of [["Terms", TERMS_URL], ["Privacy Policy", PRIVACY_URL]]) {
    const link = line.getByRole("link", { name, exact: true });
    await expect(link).toHaveAttribute("href", href);
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noreferrer");
  }
  // Right under the button, at a readable size.
  const button = await page.getByRole("button", { name: "Sign in with Discord" }).boundingBox();
  const under = await line.boundingBox();
  expect(under!.y - (button!.y + button!.height)).toBeLessThan(20);
  await expect(line).toHaveCSS("font-size", "13px");
  // The small Privacy · Terms line it replaces is gone; the camelAI Discord stays.
  await expect(page.getByRole("link", { name: "Privacy", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "camelAI Discord" })).toBeVisible();

  // Signed in from it, an account the dialog would ask isn't asked: signing in agreed.
  await page.getByRole("button", { name: "Sign in with Discord" }).click();
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);
});

test("the dialog asks over the chat; Escape and a click beside it do nothing; I agree and it's gone for good", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText("Please read our Terms of Service and Privacy Policy. To use camelBot, you need to agree to them.");
  await expect(dialog(page).getByRole("link", { name: "Terms of Service" })).toHaveAttribute("href", TERMS_URL);
  await expect(dialog(page).getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", PRIVACY_URL);
  await expect(dialog(page).getByRole("link", { name: "Terms of Service" })).toHaveAttribute("target", "_blank");
  // The chat is there under it (hidden from screen readers while the dialog asks).
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await expect(rail(page)).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "camel-builder and your bots", includeHidden: true })).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog(page)).toBeVisible();
  await page.mouse.click(8, 8);
  await page.mouse.click(1400, 880);
  await expect(dialog(page)).toBeVisible();

  await dialog(page).getByRole("button", { name: "I agree" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toBeVisible();

  // Loaded again (the address without the switch), and on other pages: never again.
  await page.goto("/?fast");
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toBeVisible();
  await page.goto("/bots/bot_mochi?fast");
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true })).toBeVisible();
  await page.goto("/new?fast");
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeVisible();
  await page.waitForTimeout(300);
  await expect(dialog(page)).toHaveCount(0);
});

test("someone who agreed to an earlier version is told what changed, in its own paragraph; someone who never agreed isn't", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=again");
  await expect(dialog(page)).toBeVisible();
  const asked = dialog(page).getByText(ASKED);
  const changes = dialog(page).getByText(CHANGES, { exact: true });
  await expect(asked).toBeVisible();
  await expect(changes).toBeVisible();
  // Under the text, at its size, and said with it when the dialog opens (its description).
  const [over, under] = [(await asked.boundingBox())!, (await changes.boundingBox())!];
  expect(under.y).toBeGreaterThanOrEqual(over.y + over.height);
  await expect(changes).toHaveCSS("font-size", "15px");
  await expect(dialog(page)).toHaveAccessibleDescription(`${ASKED} ${CHANGES}`);

  await dialog(page).getByRole("button", { name: "I agree" }).click();
  await expect(dialog(page)).toHaveCount(0);

  await page.goto("/?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toHaveAccessibleDescription(ASKED);
  await expect(dialog(page)).not.toContainText("We updated them");
});

test("the dialog asks over the create flow and a bot's page too", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "What should your bot do?", includeHidden: true })).toBeVisible();
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "mochi", exact: true, includeHidden: true })).toBeVisible();
});

test("Sign out in the dialog signs out, as the account menu's does", async ({ page }) => {
  await page.goto("/new?mock=empty&fast&mockTerms=ask");
  await expect(dialog(page)).toBeVisible();
  await dialog(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in with Discord" })).toBeFocused();
});

test("when I agree doesn't go through, the dialog says so and stays; again, it goes", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=fail");
  const agree = dialog(page).getByRole("button", { name: "I agree" });
  await agree.click();
  await expect(dialog(page).getByRole("alert")).toHaveText("Something went wrong on our side. Try again.");
  await expect(dialog(page)).toBeVisible();
  await agree.click();
  await expect(dialog(page)).toHaveCount(0);
});

test("when the Terms changed since the page loaded, I agree says to reload, and the dialog stays", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=changed");
  await dialog(page).getByRole("button", { name: "I agree" }).click();
  await expect(dialog(page).getByRole("alert")).toHaveText("The Terms changed. Reload the page to read the new ones.");
  await expect(dialog(page)).toBeVisible();
});

test("an idea's link makes nothing until I agree, then makes its bot and starts camel-builder on it", async ({ page }) => {
  // Back from Discord with the idea the link carried (the server's /new?idea=<id>), never having seen the sign-in page.
  await page.goto(`/new?mock=empty&fast&mockTerms=ask&mockIdea=${encodeURIComponent("Roll dice for our D&D group")}&idea=idea_link`);
  await expect(dialog(page)).toBeVisible();
  // It says what agreeing starts here.
  await expect(dialog(page)).toContainText("Please read our Terms of Service and Privacy Policy. To start making your bot, you need to agree to them.");
  await page.waitForTimeout(800);
  expect(await serverNames(page)).toEqual([]);
  await expect(page.getByText("Making your bot…")).toHaveCount(0);

  await dialog(page).getByRole("button", { name: "I agree" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => serverNames(page)).toHaveLength(1);
  await expect(page.getByRole("article", { name: "Rowan" })).toContainText(/@\S+ Roll dice for our D&D group/);
});
