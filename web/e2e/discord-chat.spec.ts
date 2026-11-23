import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/**
 * The Discord-style UI's home: the chat with camel-builder about all your bots, and the test channel of
 * the bot it's about beside it. Mock mode's camel-builder asks as camelRun does (src/api/mock/user-builder.ts).
 */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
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
/** Seeded mode's chat, once it's read (its newest message, about penny, shows). */
const open = async (page: Page, query = "", fast = true) => {
  await page.goto(`/?mock=seeded${fast ? "&fast" : ""}${query}`);
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const deleteBots = (page: Page, ids: string[]) =>
  page.evaluate(
    async (list) => {
      const { api } = window as unknown as MockWindow;
      for (const id of list) await api.deleteBot(id);
    },
    ids,
  );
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
  const line = page.getByRole("button", { name: /^Updated quizzy · checks passed · .*steps$/ }).last();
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
  await expect(page.getByText("Which bot?", { exact: true })).toBeVisible();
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
  await expect(page.getByRole("log", { name: "Messages with camel-builder" })).toBeVisible();
  await ask(page, "@mochi publish the changes");
  // Said to screen readers as it comes.
  await expect(page.locator("p[aria-live=polite]").filter({ hasText: "camel-builder is asking:" })).toHaveText("camel-builder is asking: Publish mochi's changes?");
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Publish mochi's changes?");
  await expect(card).toContainText("mochi in #dice-tower switches to its saved changes.");
  await expect(card).not.toContainText("bot__publish_bot");
  await card.getByRole("button", { name: "Publish" }).click();
  await expect(card).toContainText("You published v3");
  await expect(card).toContainText("Published @mochi v3.");

  await ask(page, "@mochi publish again");
  // The card's own Not now (penny's Publish card, from the app, has one too).
  await page.getByRole("article", { name: "camel-builder" }).last().getByRole("button", { name: "Not now" }).click();
  await expect(page.getByText("Not published")).toBeVisible();
  await expect(page.getByText("OK, @mochi isn't published.")).toBeVisible();

  // A new message instead: the card closes, saying why.
  // (The bar above the message box has its own Publish while mochi's saved code isn't live.)
  // (penny's own Publish card, never published, says just "Publish" too: this is camel-builder's card.)
  await ask(page, "@mochi publish");
  const turns = page.getByRole("article", { name: "camel-builder" });
  const asking = turns.nth((await turns.count()) - 1);
  await expect(asking.getByRole("button", { name: "Publish", exact: true })).toBeVisible();
  await ask(page, "@penny add the rules");
  await expect(page.getByText("Not answered: you sent a new message")).toBeVisible();
  await expect(asking.getByRole("button", { name: "Publish", exact: true })).toHaveCount(0);
});

test("a yes typed while a card waits answers that card; another action's words go to camel-builder instead", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi publish the changes");
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card.getByRole("button", { name: "Publish", exact: true })).toBeVisible();
  await send(page, "yes, publish it");
  await expect(card).toContainText("You published v3");
  await expect(card).toContainText("Published @mochi v3.");
  // Never sent as a message.
  await expect(page.getByRole("log", { name: "Messages with camel-builder" })).not.toContainText("yes, publish it");
});

test("its look in Discord waits for the person's click on a card that says what changes", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi give it a look in Discord");
  await expect(page.locator("p[aria-live=polite]").filter({ hasText: "camel-builder is asking:" })).toHaveText("camel-builder is asking: Change mochi's look in Discord?");
  const card = page.getByRole("article", { name: "camel-builder" }).filter({ hasText: "Change mochi's look in Discord?" });
  // mochi's first look: goblin-gm, with a look, was added to Dice Goblins before it (Oct 1, mochi Oct 8), so its look
  // still shows there, and the card says so.
  await expect(card).toContainText(
    "Name in Discord: “Mochi” · About me: “Rolls dice for our D&D group, with a button to roll again and stats for who's luckiest.” It shows in its servers, except in Dice Goblins, where goblin-gm's look shows. DMs still show camelBot.",
  );
  // The new picture itself, from camel-builder's file.
  await expect(card.getByRole("img", { name: "Its new picture" })).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(card).toContainText("New picture");
  // Its words say it all: not the generic "Allow …?", and no arguments box; every change card's buttons.
  await expect(card).not.toContainText("Allow");
  await expect(card).not.toContainText("/workspace/picture.png");
  await expect(card.getByRole("button", { name: "Not now" })).toBeVisible();
  await card.getByRole("button", { name: "Change it" }).click();
  // Done, it folds into the turn's work line; camel-builder names the server that shows another bot's look, now known.
  await expect(page.getByRole("button", { name: /^Changed its look in Discord/ })).toBeVisible();
  await expect(page.getByText("look is set. In its servers it shows as “Mochi”, except in Dice Goblins, where goblin-gm's look shows. DMs still show camelBot.")).toBeVisible();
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
  // A token is checked once typing stops (300 ms): no Enter, which a busy machine could send after the check had
  // already taken the field away.
  await field.fill(TOKEN);
  await expect(card).toContainText(/Connected: \S+/);
  await expect(card).toContainText("Token saved privately. camel-builder never saw it.");
  await expect(page.getByText("Say the word and I'll move @penny onto it.")).toBeVisible();
  // The token is nowhere on the page.
  expect(await page.content()).not.toContain(TOKEN);

  await ask(page, "@quizzy use my own app");
  await page.getByRole("article", { name: "camel-builder" }).last().getByRole("button", { name: "Not now" }).click();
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

test("a message too long to send says so, once, and isn't sent", async ({ page }) => {
  await open(page);
  await box(page).fill("x".repeat(8001));
  await expect(page.getByRole("alert")).toHaveText("That's too long to send.");
  await expect(page.getByText("8,001 of 8,000 characters.")).toBeVisible();
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("x".repeat(8001));
  await expect(page.getByRole("article", { name: "Rowan" }).last()).not.toContainText("xxxx");
});

test("Stop ends camel-builder's turn", async ({ page }) => {
  // At its own pace, to stop it midway.
  await open(page, "", false);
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

test("publishing an earlier version, rolling back and deleting each say what they do", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi publish v1 again");
  let card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Put v1 of mochi live again?");
  await expect(card).toContainText("mochi in #dice-tower goes back to v1.");
  await card.getByRole("button", { name: "Publish v1" }).click();
  await expect(card).toContainText("You put v1 live again");
  // Answered: the message box has focus again.
  await expect(box(page)).toBeFocused();

  await ask(page, "@mochi go back to v1");
  card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Roll back mochi to v1?");
  // The same buttons as its Discord DM card.
  await expect(card.getByRole("button")).toHaveText(["Roll back", "Not now"]);
  await card.getByRole("button", { name: "Not now" }).click();
  await expect(card).toContainText("Kept the current version");

  await ask(page, "@penny delete it");
  card = page.getByRole("article", { name: "camel-builder" }).last();
  await expect(card).toContainText("Delete penny?");
  await expect(card.getByRole("button")).toHaveText(["Delete penny", "Keep it"]);
  await card.getByRole("button", { name: "Delete penny" }).click();
  await expect(card).toContainText("You deleted penny");
  await expect(page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^penny,/ })).toHaveCount(0);
});

test("taking a bot out of a channel says where in words, with no ids", async ({ page }) => {
  await open(page);
  await ask(page, "@mochi remove it from #dice-tower");
  const card = replies(page).last();
  await expect(card).toContainText("Remove mochi from #dice-tower on Dice Goblins?");
  await expect(card).toContainText("mochi stops reading and answering in #dice-tower on Dice Goblins.");
  // Its words say it all: no box of the call's arguments (the bot's, server's and channel's ids).
  await expect(card).not.toContainText("bot_mochi");
  await expect(card).not.toContainText("900000000000000002");
  await expect(card).not.toContainText("920000000000000002");
  await card.getByRole("button", { name: "Remove it" }).click();
  await expect(card).toContainText("You removed mochi from #dice-tower on Dice Goblins");
  await expect(card).toContainText("@mochi is out of #dice-tower.");
});

test("an approval for a bot that's gone offers nothing: it's declined for camel-builder, saying why", async ({ page }) => {
  await page.clock.install();
  await page.clock.resume();
  await open(page);
  await ask(page, "@penny delete it");
  await expect(page.getByRole("button", { name: "Delete penny" })).toBeVisible();
  // Deleted elsewhere meanwhile (another tab). Back in the chat a while later, the page reads its bots again; the card
  // still waits, but there's nothing to approve.
  await deleteBots(page, ["bot_penny"]);
  const rail = page.getByRole("navigation", { name: "camel-builder and your bots" });
  await rail.getByRole("link", { name: /^mochi,/ }).click();
  await expect(page).toHaveURL(/\/bots\/bot_mochi/);
  await page.clock.fastForward("00:30");
  await rail.getByRole("link", { name: /^camel-builder/ }).click();
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  // Nothing to approve: the page tells camel-builder no, with why, and the card says so, with nothing to click.
  await expect(card).toContainText("camel-builder named a bot that isn't in your list, so it looked again.");
  await expect(rail.getByRole("link", { name: /^penny,/ })).toHaveCount(0);
  await expect(page.getByText("OK, @penny stays.")).toBeVisible();
  await expect(card.getByRole("button")).toHaveCount(0);
});

test("deleting your last bot in the chat keeps you in the chat", async ({ page }) => {
  await open(page);
  await expect(panel(page, "penny")).toBeVisible();
  await deleteBots(page, ["bot_mochi", "bot_quizzy"]);
  await page.goto("/?fast");
  await ask(page, "@penny delete it");
  await page.getByRole("button", { name: "Delete penny" }).click();
  await expect(page.getByText("You deleted penny")).toBeVisible();
  await expect(page.getByText("Deleted penny.")).toBeVisible();
  await expect(page).toHaveURL(/\/\?fast$/);
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(panel(page, "penny")).toHaveCount(0);
});

test("when the page's own answer to a token request fails too, the card says so and can tell camel-builder", async ({ page }) => {
  await open(page, "&mockAnswer=fail2");
  await ask(page, "@penny use my own app");
  const card = page.getByRole("article", { name: "camel-builder" }).last();
  const field = card.getByLabel("Bot token");
  await expect(field).toBeFocused();
  await field.fill(TOKEN);
  await expect(card).toContainText(/Connected: \S+/);
  await expect(card.getByRole("alert")).toHaveText("Your answer didn't go through. Try again.");
  await card.getByRole("button", { name: "Tell camel-builder" }).click();
  await expect(page.getByText("Say the word and I'll move @penny onto it.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Tell camel-builder" })).toHaveCount(0);
});

test("a reply from the camel team waits in the chat as the team's, then shows before the message that took it to camel-builder", async ({ page }) => {
  await open(page, "&mockTeam");
  const team = page.getByRole("article", { name: "camel team" });
  // At the end of the chat, as the team's (not camel-builder's), with the report it answers.
  await expect(team).toHaveCount(1);
  await expect(team).toContainText("It's fixed now; try /roll again.");
  await expect(team).toContainText("About your report Rp0rt1d2e3f4g5h6: The test channel stopped answering /roll");
  await expect(replies(page).filter({ hasText: "It's fixed now" })).toHaveCount(0);
  await noSideScroll(page);

  // The next message takes it to camel-builder: it then shows once, just before that message.
  await ask(page, "@penny thanks, it works");
  await expect(team).toHaveCount(1);
  const mine = page.getByRole("article", { name: "Rowan" }).last();
  await expect(mine).toContainText("@penny thanks, it works");
  await expect(mine).not.toContainText("team-message");
  expect(await team.evaluate((element, user) => !!(element.compareDocumentPosition(user!) & Node.DOCUMENT_POSITION_FOLLOWING), await mine.elementHandle())).toBe(true);
});
