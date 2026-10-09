import { expect, test, type Page } from "@playwright/test";

/**
 * What's being written to camel-builder, as the person moves around: a draft about another bot is set aside for it
 * (Build, Ask camel-builder to fix, Create), and the app's own words never take its place. And a new bot's first
 * message, which has to fit.
 */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const button = (page: Page, label: string) => page.getByRole("button", { name: label, exact: true });
const describe = (page: Page) => page.getByRole("textbox", { name: "What should your bot do?" });
const open = async (page: Page) => {
  await page.goto("/?ui=discord&mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};

test("Create sets aside a draft about another bot, so the new bot's test channel shows", async ({ page }) => {
  await open(page);
  await message(page).fill("@quizzy add a leaderboard");
  await expect(panel(page, "quizzy")).toBeVisible();

  await rail(page).getByRole("link", { name: "Make a new bot" }).click();
  await describe(page).fill("Roll dice for our D&D group");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("clatter");
  await button(page, "Create clatter").click();

  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(message(page)).toHaveValue("");
  await expect(page.getByText("What you were writing about quizzy is kept.")).toBeVisible();
  await expect(panel(page, "clatter")).toBeVisible();
  await expect(page.getByRole("article", { name: "Rowan" }).last()).toContainText("@clatter Roll dice for our D&D group");
  await expect(page.getByText(/@clatter is ready to try/)).toBeVisible();
  await expect(panel(page, "clatter")).toBeVisible();
  // Built again, quizzy has it back.
  await page.getByRole("button", { name: "@quizzy: open it for building" }).first().click();
  await expect(message(page)).toHaveValue("@quizzy add a leaderboard");
});

test("the app's own words never replace what was written: a fix request left untouched isn't kept over it", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi make it louder");

  // Ask camel-builder to fix on mochi: what was written is kept for mochi.
  await rail(page).getByRole("link", { name: /^mochi,/ }).click();
  await page.getByRole("button", { name: "Ask camel-builder to fix" }).click();
  await expect(message(page)).toHaveValue("@mochi the roll command is failing, can you fix it?");
  await expect(page.getByText("What you were writing about mochi is kept.")).toBeVisible();

  // Build quizzy, the request untouched: it doesn't take the place of "make it louder".
  await rail(page).getByRole("link", { name: /^quizzy,/ }).click();
  await page.getByRole("button", { name: "Build quizzy in the chat" }).click();
  await expect(message(page)).toHaveValue("@quizzy ");
  await page.getByRole("button", { name: "@mochi: open it for building" }).first().click();
  await expect(message(page)).toHaveValue("@mochi make it louder");
});

test("a new bot's description leaves room for its name, and a first message too long to send is said and dropped", async ({ page }) => {
  // "@name " (a name is 32 at most) and the description fit in a message.
  await page.goto("/new?ui=discord&mock=seeded&fast");
  await expect(describe(page)).toHaveAttribute("maxlength", String(8000 - 34));

  // One kept from before, too long once named: the server refuses it, and it isn't tried again.
  await open(page);
  await page.evaluate(() => window.sessionStorage.setItem("camel-bots:kickoff:bot_penny", "x".repeat(7995)));
  await page.reload();
  await expect(page.getByText("What you asked penny to do was too long to send. Tell camel-builder again in fewer words.")).toBeVisible();
  expect(await page.evaluate(() => window.sessionStorage.getItem("camel-bots:kickoff:bot_penny"))).toBeNull();
});
