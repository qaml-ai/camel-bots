import { expect, test, type Locator, type Page } from "@playwright/test";

/** Get help (docs/discord-ui.md) and the email it replies to: the rail's ?, the modal's three reply states, and "Your email". */

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const helpButton = (page: Page) => rail(page).getByRole("button", { name: "Get help" });
const dialog = (page: Page) => page.getByRole("dialog");
const topic = (page: Page) => dialog(page).getByRole("combobox", { name: "What do you need help with?" });
const bot = (page: Page) => dialog(page).getByRole("combobox", { name: "Which bot?" });
const description = (page: Page) => dialog(page).getByRole("textbox", { name: "What's going on?" });
/** What the mock was sent (`window.mockHelp`). */
const sentRequests = (page: Page) => page.evaluate(() => (window as unknown as { mockHelp?: Array<Record<string, unknown>> }).mockHelp ?? []);

async function openHelp(page: Page, url: string) {
  await page.goto(url);
  await helpButton(page).click();
  await expect(dialog(page).getByRole("heading", { name: "Get help" })).toBeVisible();
}
async function fill(page: Page, text = "mochi stopped answering /mochi roll") {
  await topic(page).click();
  await page.getByRole("option", { name: "My bot isn't working" }).click();
  await dialog(page).getByText("I'm blocked").click();
  await description(page).fill(text);
}
/** A real paste: the code on the clipboard, then Ctrl/Cmd+V in a box. */
async function paste(page: Page, box: Locator, text: string) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await box.focus();
  await page.keyboard.press("ControlOrMeta+V");
}
const digits = (page: Page) => dialog(page).getByRole("group", { name: "6-digit code" }).getByRole("textbox");

test("the rail's Get help: its tooltip, the open bot picked, what's required, and Cancel keeps the draft", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await helpButton(page).hover();
  await expect(page.getByRole("tooltip", { name: "Get help" })).toBeVisible();
  // It sits in the rail's bottom block, just above the avatar.
  const help = (await helpButton(page).boundingBox())!;
  const avatar = (await rail(page).getByRole("button", { name: "Rowan: your account" }).boundingBox())!;
  expect(help.y).toBeLessThan(avatar.y);
  expect(avatar.y - (help.y + help.height)).toBeLessThan(16);

  await helpButton(page).click();
  const modal = dialog(page);
  await expect(modal).toHaveAccessibleName("Get help");
  await expect(modal).toContainText("Tell us what's going on and we'll take a look.");
  await expect(modal.getByRole("link", { name: "Join the camelAI Discord" })).toHaveAttribute("href", "https://discord.gg/7aMc7s9V3h");
  await expect(topic(page)).toHaveText("Make a selection");
  await expect(bot(page)).toHaveText(/mochi$/);
  await expect(modal.getByRole("radio", { name: "Just a question" })).toBeChecked();
  await expect(description(page)).toHaveAttribute("placeholder", "What happened, and what did you expect? If a bot is acting up, tell us what you typed in Discord and what it did.");
  // Every bot, then none.
  await bot(page).click();
  await expect(page.getByRole("option")).toHaveText([/mochi$/, /quizzy$/, /penny$/, /Not about a specific bot$/]);
  await page.keyboard.press("Escape");

  // Nothing filled in: the two required fields say so, and the topic takes the focus.
  await modal.getByRole("button", { name: "Send request" }).click();
  await expect(modal.getByText("This field is required")).toHaveCount(2);
  await expect(topic(page)).toBeFocused();
  await expect(topic(page)).toHaveAttribute("aria-invalid", "true");
  expect(await sentRequests(page)).toEqual([]);
  await topic(page).click();
  await page.getByRole("option", { name: "camel-builder got stuck" }).click();
  await expect(modal.getByText("This field is required")).toHaveCount(1);

  // Cancel keeps it, even over a reload; another bot's page doesn't change its bot.
  await description(page).fill("It froze halfway through a change.");
  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(modal).toBeHidden();
  await expect(helpButton(page)).toBeFocused();
  await page.goto("/bots/bot_quizzy?fast");
  await helpButton(page).click();
  await expect(topic(page)).toHaveText("camel-builder got stuck");
  await expect(bot(page)).toHaveText(/mochi$/);
  await expect(description(page)).toHaveValue("It froze halfway through a change.");

  // The counter shows near the limit.
  await expect(dialog(page).getByText(/\/ 4,000$/)).toHaveCount(0);
  await description(page).fill("x".repeat(3_600));
  await expect(dialog(page).getByText("3,600 / 4,000")).toBeVisible();
});

test("with an email on file: state A, sent, and the success screen says where the copy went", { tag: "@smoke" }, async ({ page }) => {
  await openHelp(page, "/bots/bot_mochi?mock=seeded&fast");
  const modal = dialog(page);
  await expect(modal.getByText("We'll reply to rowan@example.com")).toBeVisible();
  await expect(modal.getByText("From your Discord account")).toBeVisible();
  await fill(page);
  await modal.getByRole("button", { name: "Send request" }).click();

  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(modal).toContainText("We emailed a copy to rowan@example.com. We usually reply within a few hours on business days. Reply to that email to add anything.");
  await expect(modal).toContainText("Request ID HR-7KQ2");
  await expect(modal.getByRole("link", { name: "Join the camelAI Discord" })).toBeVisible();
  await expect(modal.getByRole("button", { name: "Add an email for next time" })).toHaveCount(0);
  const [sent] = await sentRequests(page);
  expect(sent).toMatchObject({ topic: "bot_not_working", botId: "bot_mochi", blocking: "high", description: "mochi stopped answering /mochi roll", screen: "1440x900" });
  expect(sent.page).toMatch(/\/bots\/bot_mochi\?/);
  expect(sent.requestId).toMatch(/^[0-9a-f-]{36}$/);

  // Done; opened again, it starts fresh.
  await modal.getByRole("button", { name: "Done" }).click();
  await expect(modal).toBeHidden();
  await helpButton(page).click();
  await expect(topic(page)).toHaveText("Make a selection");
  await expect(description(page)).toHaveValue("");
});

test("with no email: state B still sends, the reply comes in the camel-builder chat, and an email can be added after", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast&mockEmail=none");
  const modal = dialog(page);
  // Not on a bot's page: about no bot.
  await expect(bot(page)).toHaveText(/Not about a specific bot$/);
  await expect(modal).toContainText("Want a reply by email? Add and confirm an email before you send.");
  await expect(modal).toContainText("Otherwise we'll answer in your camel-builder chat, and you can always find us in the camelAI Discord.");
  await fill(page);
  await modal.getByRole("button", { name: "Send request" }).click();

  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(modal).toContainText(
    "The team has it. You don't have an email on your account, so we'll reply in your camel-builder chat. For the fastest help, join the camelAI Discord and mention request ID HR-7KQ2.",
  );
  expect((await sentRequests(page))[0]).toMatchObject({ botId: null });

  await modal.getByRole("button", { name: "Add an email for next time" }).click();
  await expect(modal.getByRole("heading", { name: "Your email" })).toBeVisible();
  await expect(modal).toContainText("Help replies and bot alerts go to this address.");
  await expect(modal.getByRole("textbox", { name: "Email address" })).toBeFocused();
  // Cancel goes back to the success screen.
  await modal.getByRole("button", { name: "Cancel" }).click();
  await expect(modal.getByRole("button", { name: "Add an email for next time" })).toBeFocused();
  await modal.getByRole("button", { name: "Add an email for next time" }).click();
  await modal.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await paste(page, digits(page).first(), "123456");
  await modal.getByRole("button", { name: "Confirm" }).click();
  await expect(modal.getByText("Email confirmed.")).toBeVisible();
  await expect(modal.getByText("We'll reply to pat@example.com")).toBeVisible();
  await modal.getByRole("button", { name: "Done" }).click();
  await expect(modal).toBeHidden();
  // The account label and My account share the address confirmed in Get help.
  await rail(page).getByRole("button", { name: "Rowan: your account" }).click();
  await expect(page.getByRole("menu")).toContainText("pat@example.com");
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("region", { name: "Your Discord account" })).toContainText("pat@example.com");
});

test("state C: add an email right in the modal, with a wrong code, then the code pasted, and the draft untouched", async ({ page }) => {
  await openHelp(page, "/bots/bot_mochi?mock=seeded&fast&mockEmail=none");
  const modal = dialog(page);
  await fill(page, "Half-written: the timer broke it");
  await modal.getByRole("button", { name: "Add email" }).click();
  const address = modal.getByRole("textbox", { name: "Email address" });
  await expect(address).toBeFocused();

  // Cancel puts B back, and the focus on Add email.
  await modal.getByRole("button", { name: "Cancel", exact: true }).first().click();
  await expect(modal.getByRole("button", { name: "Add email" })).toBeFocused();
  await modal.getByRole("button", { name: "Add email" }).click();

  // Not an address; then Enter sends the code (not the request).
  await address.fill("pat@");
  await address.press("Enter");
  await expect(modal.getByRole("alert")).toHaveText("Enter a valid email address");
  await address.fill("pat@example.com");
  await address.press("Enter");
  await expect(modal).toContainText("We sent a 6-digit code to pat@example.com.");
  expect(await sentRequests(page)).toEqual([]);
  await expect(digits(page)).toHaveCount(6);
  await expect(digits(page).first()).toBeFocused();
  await expect(modal.getByText(/^Resend in (1:00|0:59)$/)).toBeVisible();

  // Too short, then wrong.
  await page.keyboard.type("12");
  await modal.getByRole("button", { name: "Confirm" }).click();
  await expect(modal.getByRole("alert")).toHaveText("The code is 6 digits");
  await expect(digits(page).nth(2)).toBeFocused();
  await page.keyboard.type("1111");
  await page.keyboard.press("Enter");
  await expect(modal.getByRole("alert")).toHaveText("That code isn't right.");
  await expect(digits(page).first()).toBeFocused();
  await expect(digits(page).first()).toHaveValue("");

  // Pasted into any box, the code fills all six.
  await paste(page, digits(page).nth(3), "Your camel bots code: 123456");
  for (const [index, digit] of [..."123456"].entries()) await expect(digits(page).nth(index)).toHaveValue(digit);
  await modal.getByRole("button", { name: "Confirm" }).click();
  await expect(modal.getByText("Email confirmed.")).toBeVisible();
  await expect(modal.getByText("We'll reply to pat@example.com")).toBeVisible();
  await expect(modal.getByText("From your Discord account")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Change email" })).toBeFocused();
  await expect(description(page)).toHaveValue("Half-written: the timer broke it");

  await modal.getByRole("button", { name: "Send request" }).click();
  await expect(modal).toContainText("We emailed a copy to pat@example.com.");
});

test("a wrong email code returns focus after the cleared boxes commit, even when a frame runs first", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast&mockEmail=none");
  const modal = dialog(page);
  await modal.getByRole("button", { name: "Add email" }).click();
  await modal.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(digits(page).first()).toBeFocused();
  await page.keyboard.type("111111");
  // Force the adverse ordering: a requested frame runs before React commits the error and cleared values.
  // focusCode reads DOM values, so focusing in that frame would select the last still-full box.
  await page.evaluate(() => {
    window.requestAnimationFrame = (callback) => { callback(performance.now()); return 0; };
  });
  await page.keyboard.press("Enter");
  await expect(modal.getByRole("alert")).toHaveText("That code isn't right.");
  await expect(digits(page).first()).toHaveValue("");
  await expect(digits(page).first()).toBeFocused();
});

test("Change opens step 1 empty, and a send while adding goes as things stand", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast");
  const modal = dialog(page);
  await modal.getByRole("button", { name: "Change email" }).click();
  await expect(modal.getByRole("textbox", { name: "Email address" })).toHaveValue("");
  await expect(modal.getByRole("textbox", { name: "Email address" })).toBeFocused();
  await modal.getByRole("button", { name: "Cancel", exact: true }).first().click();
  await expect(modal.getByText("We'll reply to rowan@example.com")).toBeVisible();
  await expect(modal.getByRole("button", { name: "Change email" })).toBeFocused();

  // Mid-way through adding one, the request goes with the email on file (here Discord's).
  await modal.getByRole("button", { name: "Change email" }).click();
  await fill(page);
  await modal.getByRole("button", { name: "Send request" }).click();
  await expect(modal).toContainText("We emailed a copy to rowan@example.com.");
});

test("the resend countdown, Resend code, and asking again too soon", async ({ page }) => {
  await page.clock.install();
  await openHelp(page, "/?mock=seeded&fast&mockEmail=none");
  const modal = dialog(page);
  await modal.getByRole("button", { name: "Add email" }).click();
  await modal.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(modal.getByText(/^Resend in (1:00|0:59)$/)).toBeVisible();
  await expect(modal.getByRole("button", { name: "Resend code" })).toHaveCount(0);
  await page.clock.fastForward(18_000);
  await expect(modal.getByText(/^Resend in 0:4[12]$/)).toBeVisible();

  // Another address meanwhile is fine; the same one again is too soon, and says how long.
  await modal.getByRole("button", { name: "Use a different email" }).click();
  const address = modal.getByRole("textbox", { name: "Email address" });
  await expect(address).toHaveValue("pat@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(modal.getByRole("alert")).toHaveText(/^You can ask for another code in 4[12] s\.$/);

  await page.clock.fastForward(45_000);
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(modal.getByText(/^Resend in (1:00|0:59)$/)).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect(modal.getByText(/^Resend in/)).toHaveCount(0);
  await modal.getByRole("button", { name: "Resend code" }).click();
  await expect(modal.getByText(/^Resend in (1:00|0:59)$/)).toBeVisible();
});

test("codes that can't be sent: a bounce, and too many", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast&mockEmail=none");
  const modal = dialog(page);
  await modal.getByRole("button", { name: "Add email" }).click();
  const address = modal.getByRole("textbox", { name: "Email address" });
  await address.fill("bounce@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(modal.getByRole("alert")).toHaveText("We couldn't send the code. Try again in a moment.");
  await address.fill("limit@example.com");
  await modal.getByRole("button", { name: "Send code" }).click();
  await expect(modal.getByRole("alert")).toHaveText("Too many codes asked for. Try again in 42 min.");
});

test("a send that fails keeps the draft and its request; one that's limited says so", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast&mockHelp=fail");
  const modal = dialog(page);
  await fill(page);
  await modal.getByRole("button", { name: "Send request" }).click();
  await expect(modal.getByRole("alert")).toHaveText("Something went wrong on our side. Try again.");
  await expect(description(page)).toHaveValue("mochi stopped answering /mochi roll");
  // Sent again as it is: the same request (one requestId).
  await modal.getByRole("button", { name: "Send request" }).click();
  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  const [first, second] = await sentRequests(page);
  expect(second.requestId).toBe(first.requestId);

  await openHelp(page, "/?fast&mockHelp=limited");
  await fill(page);
  await dialog(page).getByRole("button", { name: "Send request" }).click();
  await expect(dialog(page).getByRole("alert")).toHaveText("You've sent a lot of requests in the last hour. Try again in 38 min, or ask in the camelAI Discord.");
  // Changed after a failure, it's a new request.
  await description(page).fill("mochi stopped answering /mochi roll, again");
  await dialog(page).getByRole("button", { name: "Send request" }).click();
  await expect.poll(async () => (await sentRequests(page)).length).toBe(2);
  const [before, after] = await sentRequests(page);
  expect(after.requestId).not.toBe(before.requestId);
});

test("a request whose id the server has with other words goes again, quietly, as a new one", async ({ page }) => {
  await openHelp(page, "/?mock=seeded&fast&mockHelp=changed");
  await fill(page);
  await dialog(page).getByRole("button", { name: "Send request" }).click();
  await expect(dialog(page).getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(dialog(page).getByRole("alert")).toHaveCount(0);
  const [refused, again] = await sentRequests(page);
  expect(again.requestId).not.toBe(refused.requestId);
  expect({ ...again, requestId: "" }).toEqual({ ...refused, requestId: "" });
});

test("before the first bot there's no rail: /new has its own quiet Get help, which sends without an email", async ({ page }) => {
  await page.goto("/?mock=empty&fast&mockEmail=none");
  await expect(page).toHaveURL(/\/new$/);
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await expect(rail(page)).toBeHidden();
  // The flow keeps its focus and its main action; Get help is the header's quiet ?, with its tooltip.
  await expect(page.getByRole("textbox", { name: "What should your bot do?" })).toBeFocused();
  const help = page.getByRole("main").locator("header").getByRole("button", { name: "Get help" });
  await expect(help).toHaveCount(1);
  await help.hover();
  await expect(page.getByRole("tooltip", { name: "Get help" })).toBeVisible();
  await help.click();
  const modal = dialog(page);
  await expect(modal.getByRole("heading", { name: "Get help" })).toBeVisible();
  // No bots to pick: only "Not about a specific bot".
  await expect(bot(page)).toHaveText(/Not about a specific bot$/);
  await bot(page).click();
  await expect(page.getByRole("option")).toHaveText([/Not about a specific bot$/]);
  await page.keyboard.press("Escape");
  await topic(page).click();
  await page.getByRole("option", { name: "camel-builder got stuck" }).click();
  await description(page).fill("I don't know what to type to make my first bot.");
  await modal.getByRole("button", { name: "Send request" }).click();

  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(modal).toContainText("so we'll reply in your camel-builder chat");
  await expect(modal).toContainText("mention request ID HR-7KQ2");
  expect((await sentRequests(page))[0]).toMatchObject({ topic: "builder_stuck", botId: null });
  expect((await sentRequests(page))[0].page).toMatch(/\/new$/);
  await modal.getByRole("button", { name: "Done" }).click();
  await expect(modal).toBeHidden();
  await expect(help).toBeFocused();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();

  // With bots, the rail is beside the flow on a computer: its ? is the one, and the header has only Close.
  await page.goto("/new?mock=seeded&fast");
  await expect(page.getByRole("main").locator("header").getByRole("link", { name: "Close" })).toBeVisible();
  await expect(page.getByRole("main").locator("header").getByRole("button", { name: "Get help" })).toBeHidden();
  await expect(helpButton(page)).toBeVisible();
});

test("My account's Add email opens Your email and updates the account and notification hint", async ({ page }) => {
  await page.goto("/settings/account?mock=seeded&fast&mockEmail=none");
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const sidebar = settings.getByRole("navigation", { name: "Settings", exact: true });
  await sidebar.getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(settings.getByRole("switch", { name: "Tell me when a bot has a problem" })).toHaveAccessibleDescription("A DM from camelBot.");
  await sidebar.getByRole("link", { name: "My account", exact: true }).click();
  await expect(settings.getByText("No email yet", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Add email", exact: true }).click();
  const yours = page.getByRole("dialog", { name: "Your email" });
  await expect(yours).toContainText("Help replies and bot alerts go to this address.");
  await expect(yours.getByRole("textbox", { name: "Email address" })).toBeFocused();
  await yours.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
  await yours.getByRole("button", { name: "Send code" }).click();
  await paste(page, digits(page).first(), "123456");
  await yours.getByRole("button", { name: "Confirm" }).click();
  await expect(yours.getByText("Email confirmed.")).toBeVisible();
  await yours.getByRole("button", { name: "Done" }).click();
  await expect(yours).toBeHidden();

  await expect(settings.getByRole("button", { name: "Change", exact: true })).toBeFocused();
  await expect(settings.getByRole("region", { name: "Your Discord account" })).toContainText("pat@example.com");
  await sidebar.getByRole("link", { name: "Notifications", exact: true }).click();
  await expect(settings.getByRole("switch", { name: "Tell me when a bot has a problem" })).toHaveAccessibleDescription("A DM from camelBot, and an email to pat@example.com.");
});

test("My account's Change opens the Discord email, and Escape returns focus to Change", async ({ page }) => {
  // Discord's: Change, from the dialog.
  await page.goto("/settings/account?mock=seeded&fast&mockEmail=discord");
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  const change = settings.getByRole("button", { name: "Change", exact: true });
  await expect(settings.getByRole("region", { name: "Your Discord account" })).toContainText("rowan@example.com");
  await change.click();
  const yours = page.getByRole("dialog", { name: "Your email" });
  await expect(yours.getByText("We'll reply to rowan@example.com")).toBeVisible();
  await expect(yours.getByText("From your Discord account")).toBeVisible();
  await yours.getByRole("button", { name: "Change email" }).click();
  await expect(yours.getByRole("textbox", { name: "Email address" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(yours).toBeHidden();
  // Escape belongs to the dialog: Settings stays open underneath it.
  await expect(settings).toBeVisible();
  await expect(change).toBeFocused();
});

test("a reply from the team about a help request says so in the chat", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTeam=help");
  await expect(page.getByRole("article", { name: "camel team" })).toContainText("About your help request HR-7KQ2: mochi stopped answering /mochi roll");
});
