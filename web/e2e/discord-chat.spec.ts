import { expect, test, type Page } from "@playwright/test";

/**
 * The Discord-style UI's home (?ui=discord): the chat with camel-builder about all your bots, and the test channel of
 * the bot it's about beside it. Mock mode's camel-builder asks as camelRun does (src/api/mock/user-builder.ts).
 */

const box = (page: Page) => page.getByRole("textbox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const picker = (page: Page) => page.getByRole("button", { name: /Pick a bot to test/ });
const working = (page: Page) => page.getByText("is working…");
const send = async (page: Page, text: string) => {
  await box(page).fill(text);
  await box(page).press("Enter");
};
const replies = (page: Page) => page.getByRole("article", { name: "camel-builder" });
/** Sends, and waits for camel-builder's answer: done, or waiting on the person. */
const ask = async (page: Page, text: string) => {
  const before = await replies(page).count();
  await send(page, text);
  await expect.poll(() => replies(page).count()).toBeGreaterThan(before);
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", /^(ready|input_required)$/);
};
const open = (page: Page, query = "", fast = true) => page.goto(`/?ui=discord&mock=seeded${fast ? "&fast" : ""}${query}`);
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
/** A token the mock "Discord" accepts. */
const TOKEN = `${Buffer.from("1300000000000000042").toString("base64").replace(/=+$/, "")}.GmOcK1.${"mockSecretPartOfTheTokenDoNotUse".slice(0, 30)}`;

test("sends a message, works on the bot it mentions, and folds the work into one line", async ({ page }) => {
  await open(page);
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  // The chat so far, the newest at the bottom; the panel on the bot it was about last.
  await expect(page.getByText("is ready to try. It has /welcome")).toBeInViewport();
  await expect(panel(page, "penny")).toBeVisible();
  await noSideScroll(page);

  await send(page, "@quizzy add a leaderboard");
  await expect(box(page)).toHaveValue("");
  await expect(page.getByRole("article", { name: "Rowan" }).last()).toContainText("@quizzy add a leaderboard");
  await expect(working(page)).toBeVisible();
  await expect(working(page)).toBeHidden();
  // The newest of them (camel-builder changed quizzy before).
  const line = page.getByRole("button", { name: "Updated quizzy · checks passed" }).last();
  await expect(line).toBeVisible();
  await expect(page.getByText('Updated @quizzy as you asked ("add a leaderboard")')).toBeVisible();
  // Its steps, in plain words, one click away.
  await line.click();
  await expect(line).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("listitem").filter({ hasText: /^Read its code$/ }).last()).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Tried \/quizzy trivia$/ }).last()).toBeVisible();
  // The panel follows the bot it worked on.
  await expect(panel(page, "quizzy")).toBeVisible();
  await noSideScroll(page);
});

test("@ suggests your bots above the box, by keyboard or mouse, and the panel follows the mention", async ({ page }) => {
  await open(page);
  await box(page).click();
  await box(page).pressSequentially("Make @q");
  const list = page.getByRole("listbox", { name: "Bots matching @q" });
  await expect(list.getByRole("option")).toHaveText([/quizzy\s*Paused/]);
  await expect(box(page)).toHaveAttribute("aria-expanded", "true");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("Make @quizzy ");
  await expect(list).toBeHidden();
  // Being mentioned, it's the one tested.
  await expect(panel(page, "quizzy")).toBeVisible();

  await box(page).pressSequentially("and @");
  await expect(page.getByRole("listbox", { name: "Bots matching @" }).getByRole("option")).toHaveCount(3);
  await box(page).press("ArrowDown");
  await expect(page.getByRole("option", { name: /quizzy/ })).toHaveAttribute("aria-selected", "true");
  await box(page).press("Escape");
  await expect(page.getByRole("listbox")).toBeHidden();
  await box(page).pressSequentially("p");
  await page.getByRole("option", { name: /penny/ }).click();
  await expect(box(page)).toHaveValue("Make @quizzy and @penny ");
  await expect(panel(page, "penny")).toBeVisible();
});

test("the panel: follows the chat, a bot picked in it, and stays on a pinned one", async ({ page }) => {
  await open(page);
  await expect(panel(page, "penny")).toBeVisible();
  await ask(page, "@mochi add a stats command");
  await expect(panel(page, "mochi")).toBeVisible();
  await expect(panel(page, "mochi")).toContainText("Live in #dice-tower");

  // Picked in the panel: it shows, until the chat moves on.
  await picker(page).click();
  await page.getByRole("menuitem", { name: /quizzy/ }).click();
  await expect(panel(page, "quizzy")).toBeVisible();
  await ask(page, "@penny add the rules");
  await expect(panel(page, "penny")).toBeVisible();

  // Pinned: it stays while the chat is about others.
  await picker(page).click();
  await page.getByRole("menuitemcheckbox", { name: "Keep testing penny here" }).click();
  await expect(picker(page)).toHaveAccessibleName(/Testing penny, kept here/);
  await ask(page, "@mochi make it louder");
  await expect(panel(page, "penny")).toBeVisible();
  await picker(page).click();
  await expect(page.getByRole("menuitemcheckbox", { name: "Keep testing penny here" })).toHaveAttribute("aria-checked", "true");
  await page.getByRole("menuitemcheckbox", { name: "Keep testing penny here" }).click();
  await expect(panel(page, "mochi")).toBeVisible();
});

test("asks which bot when a message names none, and goes on with the one picked", async ({ page }) => {
  await open(page, "&mockAnswer=fail");
  // Testing quizzy while camel-builder has penny open.
  await picker(page).click();
  await page.getByRole("menuitem", { name: /quizzy/ }).click();
  await ask(page, "make the replies friendlier");
  await expect(page.getByText("Which bot?")).toBeVisible();
  const choices = page.getByRole("article", { name: "camel-builder" }).last().getByRole("button");
  await expect(choices).toHaveText([/penny$/, /quizzy$/, /mochi$/, "All bots"]);

  // An answer that doesn't go through: the question stays, saying so.
  await page.getByRole("button", { name: "quizzy", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Your answer didn't go through. Try again." })).toBeVisible();
  await page.getByRole("button", { name: "quizzy", exact: true }).click();
  await expect(page.getByText("You picked")).toContainText("You picked @quizzy");
  await expect(page.getByRole("article", { name: "camel-builder" }).last()).toContainText('Updated @quizzy as you asked ("make the replies friendlier")');
  await expect(working(page)).toBeHidden();
});

test("publishing waits for the person's click on a card, in plain words", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi publish the changes");
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Publish mochi's changes?");
  await expect(card).toContainText("mochi in #dice-tower switches to the changes you just tried.");
  await expect(card).not.toContainText("bot__publish_bot");
  await card.getByRole("button", { name: "Publish" }).click();
  await expect(card).toContainText("You published v3");
  await expect(card).toContainText("Published @mochi v3.");

  await ask(page, "@mochi publish again");
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText("Not published")).toBeVisible();
  await expect(page.getByText("OK, @mochi isn't published.")).toBeVisible();

  // A new message instead: the card closes, saying why.
  await ask(page, "@mochi publish");
  await expect(page.getByRole("button", { name: "Publish" })).toBeVisible();
  await ask(page, "@penny add the rules");
  await expect(page.getByText("Not answered: you sent a new message")).toBeVisible();
  await expect(page.getByRole("button", { name: "Publish" })).toHaveCount(0);
});

test("asks for a bot token on a card with the private token field, never in the chat", async ({ page }) => {
  await open(page);
  await ask(page, "@penny use my own app");
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Connect penny's Discord app");
  await expect(card).toContainText("Goes straight to Camel, not into the chat.");
  const field = card.getByLabel("Bot token");
  await field.fill("not a token");
  await field.press("Enter");
  await expect(card).toContainText("That's not a bot token.");
  await field.fill(TOKEN);
  await field.press("Enter");
  await expect(card).toContainText(/Connected: \S+/);
  await expect(card).toContainText("Token saved privately. camel-builder never saw it.");
  await expect(page.getByText("Say the word and I'll move @penny onto it.")).toBeVisible();
  // The token is nowhere on the page.
  expect(await page.content()).not.toContain(TOKEN);

  await ask(page, "@quizzy use my own app");
  await page.getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText("No token added")).toBeVisible();
});

test("✎ and a mention open a bot for building: its @name in the box, the rest kept", async ({ page }) => {
  await open(page);
  await box(page).fill("make it louder");
  await panel(page, "penny").getByRole("button", { name: "Ask camel-builder to change penny" }).click();
  await expect(box(page)).toHaveValue("@penny make it louder");
  await expect(box(page)).toBeFocused();
  expect(await box(page).evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(7);

  // A mention in the chat: a draft about another bot is kept for it, and comes back.
  await box(page).fill("@quizzy add a leaderboard");
  await page.getByRole("button", { name: "@mochi: open it for building" }).first().click();
  await expect(box(page)).toHaveValue("@mochi ");
  await expect(page.getByText("What you were writing about quizzy is kept.")).toBeVisible();
  await expect(panel(page, "mochi")).toBeVisible();
  await page.getByRole("button", { name: "@quizzy: open it for building" }).first().click();
  await expect(box(page)).toHaveValue("@quizzy add a leaderboard");
  await expect(panel(page, "quizzy")).toBeVisible();
});

test("a message too long to send says so, and stop ends camel-builder's turn", async ({ page }) => {
  // At its own pace, to stop it midway.
  await open(page, "", false);
  await box(page).fill("x".repeat(8001));
  await expect(page.getByRole("alert")).toHaveText("That's too long to send: 8,001 of 8,000 characters.");
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("x".repeat(8001));

  const updated = page.getByRole("button", { name: /Updated mochi/ });
  const before = await updated.count();
  await box(page).fill("@mochi add stats");
  await box(page).press("Enter");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(working(page)).toBeHidden();
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", "ready");
  // It stopped before changing mochi.
  await expect(updated).toHaveCount(before);
});
