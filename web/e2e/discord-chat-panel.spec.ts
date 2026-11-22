import { expect, test, type Page } from "@playwright/test";

/** The chat's test panel and a new bot's first message, at the edges: Discord's /bot form, a kickoff from before a reload. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const asked = (page: Page) => page.getByRole("article", { name: "Rowan" }).filter({ hasText: "@penny Post the rules too" });
const open = async (page: Page) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
};
/** penny's first message, kept from before a reload and marked on its way `ago` ms before now. */
const onItsWay = (page: Page, ago: number) =>
  page.evaluate((before) => {
    window.sessionStorage.setItem("camel-bots:kickoff:bot_penny", "Post the rules too");
    window.sessionStorage.setItem("camel-bots:kickoff:bot_penny:sending", String(Date.now() - before));
  }, ago);

test("the test channel takes a command in Discord's /bot form, and Enter runs it at once", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await expect(channel).toBeVisible();
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  const replies = channel.getByRole("article", { name: "camel" });

  // Typed in full, as in Discord: one Enter runs it, as it was typed.
  await field.fill("/mochi roll");
  await field.press("Enter");
  await expect(field).toHaveValue("");
  await expect(replies).toHaveCount(1);
  await expect(channel).toContainText("used /mochi roll");
  // mochi has no look in Discord: its replies come from camelBot, as there.
  await expect(channel.getByRole("article", { name: "camelBot", exact: true })).toHaveCount(1);
  // The short form still works.
  await field.fill("/roll");
  await field.press("Enter");
  await expect(replies).toHaveCount(2);

  // Half typed: Enter completes the name, in the form typed, and the next Enter runs it.
  await field.pressSequentially("/mochi ro");
  await field.press("Enter");
  await expect(field).toHaveValue("/mochi roll ");
  await field.press("Enter");
  await expect(field).toHaveValue("");
  await expect(replies).toHaveCount(3);
});

test("a first message on its way from before a reload is sent once its minute is up, if it never arrived", async ({ page }) => {
  await page.clock.install();
  await page.clock.resume();
  await open(page);
  await onItsWay(page, 1_000);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // Waited for, not sent again at once.
  await page.waitForTimeout(500);
  await expect(asked(page)).toHaveCount(0);
  // The minute is up, the person still here: it's taken as lost, and sent.
  await page.clock.fastForward("01:05");
  await expect(asked(page)).toHaveCount(1);
  expect(await page.evaluate(() => window.sessionStorage.getItem("camel-bots:kickoff:bot_penny"))).toBeNull();
});

test("a first message on its way from before a reload is forgotten as soon as it shows up in the chat", async ({ page }) => {
  await open(page);
  await onItsWay(page, 1_000);
  await page.reload();
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // It arrives (here, typed: the same message).
  await message(page).fill("@penny Post the rules too");
  await message(page).press("Enter");
  await expect.poll(() => page.evaluate(() => window.sessionStorage.getItem("camel-bots:kickoff:bot_penny"))).toBeNull();
  await expect(asked(page)).toHaveCount(1);
});

test("the test channel is shared with camel-builder: its tries show there as its own, and it hears what you tried", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  const replies = channel.getByRole("article", { name: "camel" });

  // As on Discord, a message gets the bot's attention only when it addresses it.
  await field.fill("hi");
  await field.press("Enter");
  await expect(channel).toContainText("No reply. This message didn't address the bot (like “mochi, hi”); in its channels on Discord it still gets it.");
  await field.fill("mochi, hi");
  await field.press("Enter");
  await expect(replies).toHaveCount(1);
  await expect(replies.first()).toContainText("Type / to see what I can do.");

  // A button names the message it's on; the answer says what was clicked.
  await field.fill("/mochi roll");
  await field.press("Enter");
  await expect(replies).toHaveCount(2);
  await replies.last().getByRole("button", { name: "Roll again" }).click();
  await expect(replies).toHaveCount(3);
  await expect(channel).toContainText("clicked “Roll again”");

  // camel-builder tries its draft there, marked as its own.
  await message(page).fill("@mochi add something fun");
  await message(page).press("Enter");
  await expect(channel.getByText("camel-builder", { exact: true }).first()).toBeVisible();
  await expect(channel.getByText("DRAFT").first()).toBeVisible();
  // What you tried went along with your message, folded away under your words.
  const mine = page.getByRole("article", { name: "Rowan" }).filter({ hasText: "add something fun" });
  await expect(mine.getByText("camel-builder saw what you tried in the test channel")).toBeVisible();
  await expect(mine.getByText("<preview-news>")).toHaveCount(0);
  await mine.getByText("camel-builder saw what you tried in the test channel").click();
  await expect(mine).toContainText("the person used /roll");
});

test("AI in the test channel is real and costs: each answer says what, and the day's camel-builder budget shows", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  // The mock's camel-builder spent 21 credits of its 60 today; each answer here costs about half a credit.
  await expect(channel.getByText("AI today: 21 of 60 credits")).toBeVisible();
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  await field.fill("mochi, hi");
  await field.press("Enter");
  await expect(channel.getByText("AI under 1 credit")).toBeVisible();
  await expect(channel.getByText("AI today: 22 of 60 credits")).toBeVisible();
  await field.fill("mochi, again");
  await field.press("Enter");
  await expect(channel.getByText("AI under 1 credit")).toHaveCount(2);
  await expect(channel.getByText("AI today: 22 of 60 credits")).toBeVisible();
});

test("the test channel's Simulate lists the bot's timers in words, and runs one now", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await channel.getByRole("button", { name: "Simulate" }).click();
  // daily-roll, "0 9 * * *" in UTC: its time is the person's own.
  const timer = page.getByRole("menuitem", { name: "Run Daily roll now" });
  await expect(timer).toContainText(/Every day at \d{1,2}:00 [AP]M/);
  await timer.click();
  await expect(channel).toContainText("ran the ⏰ timer “Daily roll”");
  await expect(channel).toContainText("Daily roll: 🎲");
});

test("in the test channel you can talk as someone else, in #general, reply to the bot, and fill in a command's form", async ({ page }) => {
  await open(page);
  // mochi gets a command with a form (as a manifest modal would give it).
  await page.evaluate(() => {
    const state = JSON.parse(window.sessionStorage.getItem("camel-bots:mock")!);
    state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi").commands.push("feedback");
    window.sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/");
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const replies = channel.getByRole("article", { name: "camel" });

  // As Alex, in #general.
  await channel.getByRole("button", { name: /^Talking as Rowan in #try-mochi/ }).click();
  await page.getByRole("menuitemradio", { name: "Alex" }).click();
  await channel.getByRole("button", { name: /^Talking as Alex in #try-mochi/ }).click();
  await page.getByRole("menuitemradio", { name: "general" }).click();
  const field = channel.getByRole("combobox", { name: "Message #general" });
  await field.fill("mochi, hi");
  await field.press("Enter");
  await expect(channel.getByRole("article", { name: "Alex" })).toContainText("in #general");
  await expect(replies.last()).toContainText("Hi Alex (in #general)!");

  // A reply to the bot addresses it, without its name.
  await replies.last().hover();
  await replies.last().getByRole("button", { name: "Reply to camel" }).click();
  await expect(channel.getByText("Replying to camel")).toBeVisible();
  await field.fill("thanks");
  await field.press("Enter");
  await expect(channel.getByText("Replying to camel")).toHaveCount(0);
  await expect(replies.last()).toContainText("You're welcome, Alex!");

  // A command with a form opens it; its submit is the bot's.
  await field.fill("/mochi feedback");
  await field.press("Enter");
  const form = page.getByRole("dialog", { name: "Feedback" });
  await expect(form).toHaveAccessibleDescription("/mochi feedback opens this form in Discord.");
  // Submit is on; with the box empty it says so there, and sends nothing.
  await form.getByRole("button", { name: "Submit" }).click();
  await expect(form.getByText("This field is required")).toBeVisible();
  await expect(form.getByLabel(/What's on your mind/)).toBeFocused();
  await form.getByLabel(/What's on your mind/).fill("love it");
  await form.getByRole("button", { name: "Submit" }).click();
  await expect(form).toHaveCount(0);
  await expect(replies.last()).toContainText("Thanks for the feedback, Alex: “love it”");
  await expect(channel).toContainText("filled in /mochi feedback's form as Alex in #general");
});

test("the test channel's ⋯ shows what the bot saved: its tables, a table's rows, a SELECT", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  await field.fill("/mochi roll");
  await field.press("Enter");
  await expect(channel.getByRole("article", { name: "camel" })).toHaveCount(1);
  await channel.getByRole("button", { name: "More for #try-mochi" }).click();
  await page.getByRole("menuitem", { name: "See what mochi saved" }).click();
  const dialog = page.getByRole("dialog", { name: "What mochi saved" });
  // ctx.kv's table, by what it holds.
  await dialog.getByRole("list", { name: "Tables" }).getByRole("button", { name: /Saved values/ }).click();
  await expect(dialog.getByRole("table", { name: "Rows" })).toContainText("rolls");
  // The SQL box is for those who ask for it.
  await expect(dialog.getByLabel("A SELECT to run on the test data")).toBeHidden();
  await dialog.getByRole("button", { name: "Search with SQL" }).click();
  await dialog.getByLabel("A SELECT to run on the test data").fill("delete from kv");
  await dialog.getByRole("button", { name: "Run" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Only one SELECT");
});

test("the test channel's replies come from who Discord shows: the bot's look once it has one", async ({ page }) => {
  // A look with a name and a picture, set in Settings: its replies show them, as in its servers.
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  await page.getByRole("tabpanel").locator("input[name=picture]").setInputFiles({ name: "mochi.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") });
  await expect(page.getByText("mochi's picture is saved, in Camel")).toBeVisible();
  await page.getByRole("tabpanel").getByRole("button", { name: "Look in Discord", exact: true }).click();
  const look = page.getByRole("dialog", { name: "Look in Discord" });
  await look.getByLabel("Name people see in its servers").fill("Mochi the Dice Goblin");
  await look.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("mochi's look is saved")).toBeVisible();
  await look.getByRole("button", { name: "Close window" }).click();
  await page.getByRole("navigation", { name: "camel-builder and your bots" }).getByRole("link", { name: /^camel-builder/ }).click();
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });
  await field.fill("/mochi roll");
  await field.press("Enter");
  const looked = channel.getByRole("article", { name: "Mochi the Dice Goblin", exact: true });
  await expect(looked).toHaveCount(1);
  await expect(looked.locator("img").first()).toHaveAttribute("src", /^data:image\/png;base64,/);
  await expect(channel.getByRole("article", { name: "camelBot", exact: true })).toHaveCount(0);
});

test("the test channel tries joins, reactions and edits on the saved code, as whoever is picked (#224)", async ({ page }) => {
  await open(page);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const field = channel.getByRole("combobox", { name: "Message #try-mochi" });

  // Someone joins: Alex, a made-up member, from Simulate.
  await channel.getByRole("button", { name: "Simulate" }).click();
  await page.getByRole("menuitem", { name: "Someone joins the server" }).click();
  await page.getByRole("menuitem", { name: "Alex" }).click();
  // What follows is as Alex, picked in the box.
  await channel.getByRole("button", { name: /^Talking as/ }).click();
  await page.getByRole("menuitemradio", { name: "Alex" }).click();
  await expect(channel).toContainText("Welcome to the server, Alex!");
  await expect(channel).toContainText("joined the server as Alex");

  // A reaction on the bot's message, then taken off.
  const welcome = channel.getByRole("article", { name: "camelBot" }).filter({ hasText: "Welcome to the server, Alex!" });
  await welcome.hover();
  await welcome.getByRole("button", { name: "React to camelBot's message" }).click();
  await page.getByRole("menuitem", { name: "React 🎉" }).click();
  await expect(channel).toContainText("Alex reacted 🎉");
  await welcome.getByRole("button", { name: "Take the 🎉 reaction off" }).click();
  await expect(channel).toContainText("The bot finished without replying.");
  // A removal has no reply. Its trigger text exists only while the run is pending,
  // so check the completed result instead of racing that temporary line.
  await expect(welcome.getByRole("button", { name: "Take the 🎉 reaction off" })).toHaveCount(0);

  // A message of Alex's, edited by Alex: the bot hears the new text.
  await field.fill("hello there");
  await field.press("Enter");
  const said = channel.getByRole("article", { name: "Alex" }).filter({ hasText: "hello there" });
  await said.hover();
  await said.getByRole("button", { name: "Edit Alex's message" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Alex's message" });
  await dialog.getByRole("textbox", { name: "The message's new text" }).fill("hello again");
  await dialog.getByRole("button", { name: "Save edit" }).click();
  await expect(channel).toContainText("Alex edited a message to “hello again”");
  await expect(said).toHaveCount(0);
  await expect(channel.getByRole("article", { name: "Alex" }).filter({ hasText: "hello again" })).toHaveCount(1);
});
