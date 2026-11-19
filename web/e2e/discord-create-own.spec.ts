import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** The create flow on your own Discord app: connect it with its token, name it, and Create under it. */

const button = (page: Page, label: string | RegExp) => page.getByRole("button", { name: label, exact: typeof label === "string" });
const dots = (page: Page) => page.getByRole("navigation", { name: "Steps" });
const token = (page: Page) => page.getByLabel("Bot token");
const found = (page: Page) => page.locator("[data-slot=found-app]");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** A bot token the mock's pretend Discord takes: the app's id in base64, then any secret ("reset" and "grant" mean things). */
const tokenFor = (id: string, secret = "mockSecretPartOfTheTokenDoNotU") => `${Buffer.from(id).toString("base64").replace(/=+$/, "")}.GmOcK1.${secret}`;

type Server = { apps: Array<{ id: string; name: string; avatarUrl: string | null; botId: string | null; messageContent: boolean }>; bots: Array<{ id: string; name: string; avatarEmoji: string; app: { id: string } | null }> };
const server = (page: Page): Promise<Server> =>
  page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    return { apps: await api.apps(), bots: await api.bots() };
  });

/** Seeded mode's mochi, quizzy and penny: a trivia bot that chats, on your own app, at "Connect your Discord app". */
async function toConnect(page: Page, mock = "seeded") {
  await page.goto(`/new?mock=${mock}&fast`);
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked, and chat with people");
  await button(page, "Continue").click();
  await page.getByRole("radiogroup", { name: "Your bot's Discord app" }).getByText("Your own app", { exact: true }).click();
  await expect(dots(page)).toContainText("Step 2 of 4");
  await button(page, "Continue").click();
  await expect(page.getByRole("heading", { name: "Connect your Discord app" })).toBeFocused();
  await expect(dots(page)).toContainText("Step 3 of 4");
}

test("your own app: its token is checked and connected as it's pasted, then its name and picture go to Discord at Create", async ({ page }) => {
  await toConnect(page);
  await expect(page.getByText("You make Brainy in Discord, then paste its token here. About 5 minutes.")).toBeVisible();
  // Each click on Discord's developer site, with the name to give it one Copy away.
  await expect(page.getByRole("listitem").filter({ hasText: /^Click New Application/ })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Name it Brainy/ })).toBeVisible();
  await expect(button(page, "Copy name")).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: /^Click Reset Token, then Yes, do it!/ })).toBeVisible();
  await expect(button(page, "Continue")).toBeDisabled();
  expect((await server(page)).apps).toEqual([]);

  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(found(page)).toContainText(/Found \w+/);
  const appName = (await found(page).locator("strong").textContent())!;
  await expect(found(page)).toContainText("Connected. It stays connected if you stop here; you can pick it next time.");
  // Focus goes to what was found, so it's read out.
  await expect(found(page)).toBeFocused();
  await expect(page.getByText("Checked with Discord")).toBeVisible();
  // Most quick token losses are a second Reset Token or a token pasted somewhere: said right away.
  await expect(page.getByText(/Keep\s+this\s+token\s+private\.\s+Don't\s+click\s+Reset\s+Token\s+again\s+or\s+paste\s+it\s+anywhere\s+else/)).toBeVisible();
  // The token is nowhere in the page.
  expect(await page.content()).not.toContain("mockSecretPartOfTheTokenDoNotU");
  const connected = (await server(page)).apps;
  expect(connected.map((app) => [app.id, app.name, app.botId])).toEqual([["1300000000000000042", appName, null]]);

  // The live checks: token and endpoint done; both intents off on a new app. It chats, so Message Content is a warning.
  const checks = page.locator("[data-slot=app-checks]");
  const row = (id: string) => checks.locator(`[data-check=${id}]`);
  await expect(checks).toContainText("3 of 5 set up");
  await expect(row("presence")).toContainText("Only for a bot that reads members' statuses");
  await expect(row("message-content")).toHaveAttribute("data-state", "warn");
  await expect(row("message-content")).toContainText("Yours reads what people write, so it needs this.");
  await row("message-content").getByRole("button", { name: "Turn on" }).click();
  await expect(row("message-content")).toHaveAttribute("data-state", "ok");
  await expect(row("message-content")).toContainText(`On: ${appName} can read what people write.`);
  expect((await server(page)).apps[0].messageContent).toBe(true);
  await row("server-members").getByRole("button", { name: "Turn on" }).click();
  await expect(checks).toContainText("Everything's set up");

  await button(page, "Continue").click();
  await expect(dots(page)).toContainText("Step 4 of 4");
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue(appName);
  await expect(page.getByText(`This is ${appName} in Discord. Changes here update it there too.`)).toBeVisible();
  await expect(page.getByRole("radio", { name: "Its picture in Discord now" })).toBeChecked();
  await expect(page.getByRole("region", { name: "In Discord" })).toContainText("/trivia");
  await expect(page.getByRole("region", { name: "In Discord" })).toContainText("your bot's own name and picture");

  await name.fill("Trivia Pal");
  await page.getByRole("radio", { name: "Picture 🐙" }).check({ force: true });
  await expect(page.getByRole("region", { name: "In Discord" })).toContainText("Trivia Pal");
  // Nothing goes to Discord, and no bot is made, until Create.
  expect((await server(page)).apps[0].name).toBe(appName);
  await button(page, "Create Trivia Pal").click();
  // The chat with camel-builder opens on it, building it from what was asked.
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  await expect(page.getByRole("article", { name: "Rowan" }).last()).toContainText("@trivia-pal Post a trivia question when asked, and chat with people");
  const after = await server(page);
  expect(after.apps[0].name).toBe("Trivia Pal");
  expect(after.apps[0].avatarUrl).toMatch(/^data:image\/png/);
  const bot = after.bots.find((candidate) => candidate.app?.id === "1300000000000000042")!;
  expect(bot.name).toBe("trivia-pal");
  expect(after.apps[0].botId).toBe(bot.id);
});

test("a token Discord refuses says so; Requires OAuth2 Code Grant asks for a change, with Continue anyway", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000042", "thisOneWasResetLongAgoSoNope"));
  await expect(page.getByText("Discord didn't accept that token.")).toBeVisible();
  await expect(token(page)).toHaveValue("");
  await expect(button(page, "Continue")).toBeDisabled();

  await token(page).fill(tokenFor("1300000000000000043", "codeGrantIsOnForThisOneSadly"));
  await expect(page.getByText(/Requires\s+OAuth2\s+Code\s+Grant\s+is\s+on,\s+so\s+adding\s+\w+\s+to\s+a\s+server\s+won't\s+work/)).toBeVisible();
  await expect(page.locator("[data-check=code-grant]")).toHaveAttribute("data-state", "warn");
  await expect(button(page, "Continue anyway")).toBeEnabled();
  // Pasting its token again, after switching it off on Discord.
  await page.getByRole("button", { name: "paste its token again" }).click();
  await expect(token(page)).toBeFocused();
  await token(page).fill(tokenFor("1300000000000000043"));
  await expect(found(page)).toBeVisible();
  await expect(page.getByText(/Requires\s+OAuth2\s+Code\s+Grant\s+is\s+on/)).toHaveCount(0);
  await expect(page.locator("[data-check=code-grant]")).toHaveAttribute("data-state", "ok");
  await expect(button(page, "Continue")).toBeEnabled();
});

test("an app that runs another of your bots can't run this one too", async ({ page }) => {
  // ?mock=needs-token: pebble runs on its own app, Pebble.
  await toConnect(page, "needs-token");
  await token(page).fill(tokenFor("1300000000000000077"));
  await expect(page.getByText(/already runs one of your bots, and one app runs one bot/)).toBeVisible();
  await expect(found(page)).toHaveCount(0);
  await expect(button(page, "Continue")).toBeDisabled();
});

test("an app you connected before is one click, with no token; back on step 2 its card says it's connected", async ({ page }) => {
  await toConnect(page, "free-app");
  await page.getByRole("group", { name: "Apps you connected before" }).getByRole("button", { name: "Marble" }).click();
  await expect(page.getByText("Using Marble, which you connected before.")).toBeVisible();
  await expect(token(page)).toHaveCount(0);
  await expect(found(page)).toContainText("Marble");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByText("Connected: Marble")).toBeVisible();
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue("Marble");
  // Clearing the draft name leaves Marble connected, even back on the app step.
  await name.fill("");
  await dots(page).getByRole("button", { name: /^Step 2:/ }).click();
  await expect(page.getByText("Connected: Marble")).toBeVisible();
  await expect(page.getByText("Shows as Marble in DMs")).toBeVisible();
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  await expect(name).toHaveValue("");
  await name.fill("Marble");
  await button(page, "Create Marble").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = await server(page);
  const bot = after.bots.find((candidate) => candidate.app?.id === "1300000000000000101")!;
  expect(bot.name).toBe("marble");
});

test("at the limit of 25 apps, only one you connected before works", async ({ page }) => {
  await toConnect(page, "apps-full");
  await expect(page.getByText(/You've\s+connected\s+25\s+Discord\s+apps,\s+the\s+most\s+one\s+account\s+can\s+have\.\s+Use\s+one\s+you\s+connected\s+before,\s+or\s+Camel's\s+app\s+instead/)).toBeVisible();
  const before = page.getByRole("group", { name: "Apps you connected before" });
  // Clockwork needs a new token first, so it isn't offered.
  await expect(before.getByRole("button")).toHaveText(["Marble", "Lantern", "Tinsel", "Pinecone", "Thimble", "Kettle", "Acorn", "Teacup", "Bramble", "Saffron", "Tamarind", "Dandelion", "Pepper", "Quill", "Harbor", "Sprocket", "Velvet", "Nutmeg", "Willow", "Bobbin", "Compass", "Fennel", "Domino", "Gadget"]);
  await expect(button(page, "Continue")).toBeDisabled();
  // A new app's token can't be connected.
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(page.getByText(/^You've\s+connected\s+25\s+Discord\s+apps,\s+the\s+most\s+one\s+account\s+can\s+have\.\s+Remove\s+one\s+you\s+don't\s+use/)).toBeVisible();
  await expect(button(page, "Continue")).toBeDisabled();
  await before.getByRole("button", { name: "Lantern" }).click();
  await expect(button(page, "Continue")).toBeEnabled();
  await expect(found(page)).toBeFocused();
  await page.getByRole("button", { name: "Use a different app" }).click();
  await expect(token(page)).toBeFocused();
  await expect(button(page, "Continue")).toBeDisabled();
});

test("when Discord says a name change is too soon, nothing is made, and you can keep its name", async ({ page }) => {
  await toConnect(page, "free-app");
  await page.getByRole("group", { name: "Apps you connected before" }).getByRole("button", { name: "Marble" }).click();
  await button(page, "Continue").click();
  // Two name changes in the last hour, made elsewhere (Discord allows about two an hour), then a third here.
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    await api.updateApp("1300000000000000101", { name: "Marble 2" });
    await api.updateApp("1300000000000000101", { name: "Marble" });
  });
  await page.getByRole("textbox", { name: "Name" }).fill("Marbles");
  await button(page, "Create Marbles").click();
  await expect(page.getByRole("alert").filter({ hasText: /Try again in/ })).toBeVisible();
  expect((await server(page)).bots.some((bot) => bot.app?.id === "1300000000000000101")).toBe(false);
  await button(page, "Keep Marble").click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("Marble");
  await button(page, "Create Marble").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
});

test("Use Camel's app instead goes back to the choice, without adding it to the history again", async ({ page }) => {
  await toConnect(page);
  await page.getByRole("button", { name: "Use Camel's app instead" }).click();
  await expect(dots(page)).toContainText("Step 2 of 3");
  await expect(page.getByRole("radio", { name: /^Camel's app/ })).toBeChecked();
  // The browser's Back now goes to step 1, not to step 2 again.
  await page.goBack();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
});

test("holding Enter in the name makes the bot once, not again with each repeat", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await page.getByRole("textbox", { name: "What should your bot do?" }).fill("Post a trivia question when asked");
  await button(page, "Continue").click();
  await button(page, "Continue").click();
  const name = page.getByRole("textbox", { name: "Name" });
  await expect(name).toHaveValue("brainy");
  // A repeat on its own (the key held down) does nothing.
  await name.dispatchEvent("keydown", { key: "Enter", repeat: true, bubbles: true });
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/step=name$/);
  await name.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect((await server(page)).bots.filter((bot) => bot.name.startsWith("brainy")).map((bot) => bot.name)).toEqual(["brainy"]);
});

test("picking Camel's app after connecting your own makes the bot on Camel's app, and keeps the app for switching back", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(found(page)).toBeVisible();
  const appName = (await found(page).locator("strong").textContent())!;
  await page.getByRole("button", { name: "Use Camel's app instead" }).click();
  await expect(dots(page)).toContainText("Step 2 of 3");
  // Its card still says it's connected, for switching back.
  await expect(page.getByText(`Connected: ${appName}`)).toBeVisible();
  await button(page, "Continue").click();
  await expect(dots(page)).toContainText("Step 3 of 3");
  await expect(page.getByText("We suggested one. Change it if you like.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("brainy");
  await button(page, "Create brainy").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = await server(page);
  expect(after.bots.find((bot) => bot.name === "brainy")!.app).toBeNull();
  // Nothing went to its app: not its name, not a bot.
  expect(after.apps.map((app) => [app.name, app.botId])).toEqual([[appName, null]]);
});

test("Back and the Camel card after connecting, then back to your own app, keeps the app connected", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000042"));
  await expect(found(page)).toBeVisible();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("radiogroup", { name: "Your bot's Discord app" }).getByText("Camel's app", { exact: true }).click();
  await button(page, "Continue").click();
  await expect(page.getByRole("textbox", { name: "Name" })).toHaveValue("brainy");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await page.getByRole("radiogroup", { name: "Your bot's Discord app" }).getByText("Your own app", { exact: true }).click();
  await button(page, "Continue").click();
  await expect(found(page)).toBeVisible();
  await button(page, "Continue").click();
  await expect(page.getByText(/This\s+is\s+\w+\s+in\s+Discord/)).toBeVisible();
});

test("an app whose Interactions Endpoint URL points elsewhere isn't connected until you say so and paste again", async ({ page }) => {
  await toConnect(page);
  const elsewhere = tokenFor("1300000000000000044", "pointsElsewhereRightNowForSure");
  await token(page).fill(elsewhere);
  // Said at once: it comes up after the paste, away from the field.
  await expect(page.getByRole("alert").filter({ hasText: /Interactions Endpoint URL points to https:\/\/bots\.example\.com\/discord\/interactions\. Connecting points it at Camel instead/ })).toBeVisible();
  await expect(found(page)).toHaveCount(0);
  expect((await server(page)).apps).toEqual([]);
  await button(page, "Connect anyway").click();
  await expect(page.getByText(/Paste \w+'s token again to connect it\./)).toBeVisible();
  await expect(token(page)).toBeFocused();
  await token(page).fill(elsewhere);
  await expect(found(page)).toBeVisible();
  expect((await server(page)).apps.map((app) => app.id)).toEqual(["1300000000000000044"]);
});

test("a new app with no picture gets the suggested preset, sent to Discord at Create and kept on the bot", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000045", "brandNewAppWithNopictureYetOk"));
  await expect(found(page)).toBeVisible();
  await button(page, "Continue").click();
  // 🎲 🧠 👋 are mochi's, quizzy's and penny's: the trivia bot's suggestion is the first free one.
  await expect(page.getByRole("radio", { name: "Picture 💡" })).toBeChecked();
  await expect(page.getByRole("radio", { name: "Its picture in Discord now" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "In Discord" }).locator("img").first()).toHaveAttribute("src", /^data:image\/png/);
  const name = (await page.getByRole("textbox", { name: "Name" }).inputValue());
  await button(page, `Create ${name}`).click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = await server(page);
  expect(after.apps[0].avatarUrl).toMatch(/^data:image\/png/);
  expect(after.bots.find((bot) => bot.app?.id === "1300000000000000045")!.avatarEmoji).toBe("💡");
});

test("your own app's banner and About me, optional, go to Discord at Create, and its profile shows them", async ({ page }) => {
  await toConnect(page, "free-app");
  await page.getByRole("group", { name: "Apps you connected before" }).getByRole("button", { name: "Marble" }).click();
  await button(page, "Continue").click();
  const about = page.getByRole("textbox", { name: /About me/ });
  const profile = page.getByRole("region", { name: "In Discord" }).getByRole("group", { name: "Its profile in Discord" });
  // As Discord has them: none yet. Its profile shows its own name and picture, no banner, and an About me that's the
  // line Camel adds alone.
  await expect(about).toHaveValue("");
  await expect(about).toHaveAttribute("maxlength", "360");
  await expect(about).toHaveAccessibleDescription("Camel adds “Made with camelAI · bots.camelai.com” at the end of every bot's About me.");
  await expect(button(page, "Add a banner")).toBeVisible();
  await expect(profile).toContainText("Marble");
  await expect(profile).toContainText("Made with camelAI · bots.camelai.com");
  await expect(profile.locator("div").first()).toHaveCSS("background-image", "none");
  // camel-builder changes all of these on its own app too, and can draw a picture or banner.
  await expect(page.getByText("You can change these anytime in Settings, or ask camel-builder: it can draw a picture or banner too.")).toBeVisible();

  await page.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });
  await about.fill("Rolls marbles for you.");
  await expect(profile).toContainText("Marble");
  await expect(profile).toContainText(/Rolls marbles for you\.\s+Made with camelAI/);
  await expect(profile.locator("div").first()).toHaveCSS("background-image", /data:image\/png;base64,/);
  // Nothing goes to Discord until Create.
  const before = (await page.evaluate(async () => (await (window as unknown as MockWindow).api.apps()).find((app) => app.id === "1300000000000000101")))!;
  expect([before.bannerUrl, before.description]).toEqual([null, ""]);

  await button(page, "Create Marble").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = (await page.evaluate(async () => (await (window as unknown as MockWindow).api.apps()).find((app) => app.id === "1300000000000000101")))!;
  expect(after.bannerUrl).toMatch(/^data:image\/png;base64,/);
  expect(after.description).toBe("Rolls marbles for you.");
});

test("your own app's new picture and banner go to Discord in requests of their own, as the server takes 1 MB each", async ({ page }) => {
  await toConnect(page, "free-app");
  await page.getByRole("group", { name: "Apps you connected before" }).getByRole("button", { name: "Marble" }).click();
  await button(page, "Continue").click();
  // What each change to the app carries, as the page sends it.
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow & { sent?: string[][] };
    const w = window as unknown as { sent: string[][] };
    w.sent = [];
    const update = api.updateApp.bind(api);
    api.updateApp = async (appId, patch) => {
      w.sent.push(Object.keys(patch).sort());
      return update(appId, patch);
    };
  });
  await page.getByRole("textbox", { name: "Name" }).fill("Marbles");
  await page.locator("input[name=picture]").setInputFiles({ name: "face.png", mimeType: "image/png", buffer: PNG });
  await page.locator("input[name=banner]").setInputFiles({ name: "banner.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("textbox", { name: /About me/ }).fill("Rolls marbles for you.");
  await button(page, "Create Marbles").click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { sent: string[][] }).sent)).toEqual([["avatar", "name"], ["banner"], ["description"]]);
  // A body over 1 MB is refused, as the server refuses it.
  const tooBig = await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    return api.updateApp("1300000000000000101", { banner: `data:image/png;base64,${"A".repeat(1_100_000)}` }).then(() => null, (error: { status?: number }) => error.status);
  });
  expect(tooBig).toBe(413);
});

test("a bot token in the name is caught: names are public", async ({ page }) => {
  await toConnect(page, "free-app");
  await page.getByRole("group", { name: "Apps you connected before" }).getByRole("button", { name: "Marble" }).click();
  await button(page, "Continue").click();
  await page.getByRole("textbox", { name: "Name" }).fill(tokenFor("1300000000000000042"));
  await expect(page.getByText(/That looks like a bot token, not a name/)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Create/ })).toBeDisabled();
});

test("an app with no picture can keep Discord's default when a picture change is too soon", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000046", "brandNewAppWithNopictureYetOk"));
  await expect(found(page)).toBeVisible();
  await button(page, "Continue").click();
  await expect(page.getByRole("radio", { name: "Picture 💡" })).toBeChecked();
  // Two picture changes in the last hour, made elsewhere, then a third here.
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    await api.updateApp("1300000000000000046", { avatar: "data:image/png;base64,AAAA" });
    await api.updateApp("1300000000000000046", { avatar: null });
  });
  const name = await page.getByRole("textbox", { name: "Name" }).inputValue();
  await button(page, `Create ${name}`).click();
  await expect(page.getByRole("alert").filter({ hasText: /Try again in/ })).toBeVisible();
  await button(page, "Keep the current picture").click();
  await expect(page.getByRole("radio", { name: "Picture 💡" })).not.toBeChecked();
  await button(page, `Create ${name}`).click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = await server(page);
  expect(after.apps.find((app) => app.id === "1300000000000000046")!.avatarUrl).toBeNull();
  expect(after.bots.find((bot) => bot.app?.id === "1300000000000000046")!.avatarEmoji).toBe("💡");
});

test("a second try after Create failed makes the bot with the picture already sent to Discord", async ({ page }) => {
  await toConnect(page);
  await token(page).fill(tokenFor("1300000000000000047", "brandNewAppWithNopictureYetOk"));
  await expect(found(page)).toBeVisible();
  await button(page, "Continue").click();
  await page.getByRole("radio", { name: "Picture 🐙" }).check({ force: true });
  // The picture goes to Discord, then making the bot fails once.
  await page.evaluate(async () => {
    const { api } = window as unknown as MockWindow;
    const make = api.createBot;
    api.createBot = async () => {
      api.createBot = make;
      throw new Error("Something went wrong. Try again.");
    };
  });
  const name = await page.getByRole("textbox", { name: "Name" }).inputValue();
  await button(page, `Create ${name}`).click();
  await expect(page.getByText("Something went wrong. Try again.")).toBeVisible();
  const sent = (await server(page)).apps.find((app) => app.id === "1300000000000000047")!.avatarUrl;
  expect(sent).toMatch(/^data:image\/png/);
  await button(page, `Create ${name}`).click();
  await expect(page.getByRole("heading", { level: 1, name: "camel-builder" })).toBeVisible();
  const after = await server(page);
  expect(after.apps.find((app) => app.id === "1300000000000000047")!.avatarUrl).toBe(sent);
  expect(after.bots.find((bot) => bot.app?.id === "1300000000000000047")!.avatarEmoji).toBe("🐙");
});
