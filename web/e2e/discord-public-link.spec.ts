import { expect, test } from "@playwright/test";

/**
 * A link anyone can post, for a bot on Camel's app (docs/design/public-add-link.md; src/pages/discord/bot/public-link.tsx
 * and src/pages/public-bot-page.tsx): turning it on asks first, the link and its other servers, Remove, Replace link,
 * turning it off; and the public page strangers see, its Report, and a link that stopped working. On the Dashboard tab,
 * the owner's card: the link, its Terms of Service and Privacy Policy (edit, back to the ready-made one), and on its own
 * app, where Discord wants them.
 */

test("Share: turn on mochi's link after reading what it means, copy it, then turn it off", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Share" }).click();
  const row = page.locator("#let-people-use");
  const toggle = row.getByRole("switch", { name: "Anyone can add mochi" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const ask = page.getByRole("alertdialog", { name: "Let anyone add mochi?" });
  await expect(ask).toContainText("Any free AI you have goes first, then your credits.");
  await expect(ask).toContainText("Any cost or limit on those keys is yours.");
  await ask.getByRole("button", { name: "Turn on" }).click();
  await expect(toggle).toBeChecked();
  await expect(row.getByRole("link", { name: "mochi's link" })).toHaveAttribute("href", /\/b\/[a-z0-9]+$/);
  await expect(row.getByText("Not in other servers yet")).toBeVisible();
  // Off: no other servers, so nothing to take it out of.
  await toggle.click();
  const off = page.getByRole("alertdialog", { name: "Turn off mochi's link?" });
  await expect(off.getByRole("checkbox")).toHaveCount(0);
  await off.getByRole("button", { name: "Turn off" }).click();
  await expect(toggle).not.toBeChecked();
  await expect(row.getByRole("link", { name: "mochi's link" })).toHaveCount(0);
});

test("Share: other servers are searchable and paged; Remove asks first; Replace link asks first", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublic=mochi&mockPublicServers=120");
  await page.getByRole("tab", { name: "Share" }).click();
  const row = page.locator("#let-people-use");
  await row.getByRole("button", { name: "In 120 other servers" }).click();
  const list = page.getByRole("dialog", { name: "Other servers" });
  await expect(list.getByRole("listitem")).toHaveCount(50);
  await list.getByRole("button", { name: "Show more" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(100);
  await list.getByRole("searchbox", { name: "Search servers" }).fill("chess");
  await expect(list.getByRole("listitem").first()).toContainText("Chess Nerds");
  await list.getByRole("listitem").first().getByRole("button", { name: "Remove" }).click();
  const confirm = page.getByRole("alertdialog", { name: "Take mochi out of Chess Nerds?" });
  await expect(confirm).toContainText("Your link can't add it there again.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("mochi left Chess Nerds")).toBeVisible();
  await list.getByRole("button", { name: "Done" }).click();
  await expect(row.getByRole("button", { name: "In 119 other servers" })).toBeVisible();

  const before = await row.getByRole("link", { name: "mochi's link" }).getAttribute("href");
  await row.getByRole("button", { name: "Replace link" }).click();
  const replace = page.getByRole("alertdialog", { name: "Replace mochi's link?" });
  await expect(replace).toContainText("Servers that have mochi keep it.");
  await replace.getByRole("button", { name: "Replace link" }).click();
  await expect(row.getByRole("link", { name: "mochi's link" })).not.toHaveAttribute("href", before!);

  // Off with servers: they keep it unless ticked.
  await row.getByRole("switch", { name: "Anyone can add mochi" }).click();
  const off = page.getByRole("alertdialog", { name: "Turn off mochi's link?" });
  await expect(off).toContainText("The 119 other servers keep mochi.");
  await expect(off.getByRole("checkbox", { name: "Also take it out of those servers" })).not.toBeChecked();
  // Ticked, the words and the button say what it does; called off, it's unticked again next time.
  await off.getByRole("checkbox", { name: "Also take it out of those servers" }).check();
  await expect(off).toContainText("The link stops working now, and mochi leaves the 119 other servers.");
  await expect(off.getByRole("button", { name: "Turn off and remove" })).toBeVisible();
  await off.getByRole("button", { name: "Cancel" }).click();
  await row.getByRole("switch", { name: "Anyone can add mochi" }).click();
  await expect(off.getByRole("checkbox", { name: "Also take it out of those servers" })).not.toBeChecked();
  await expect(off.getByRole("button", { name: "Turn off", exact: true })).toBeVisible();
});

test("Share: a bot without per-server storage says so, and Ask camel-builder opens the chat", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublicWhy=needs_server_storage");
  await page.getByRole("tab", { name: "Share" }).click();
  const row = page.locator("#let-people-use");
  await expect(row).toContainText("First, mochi needs to keep each server's data separate.");
  await expect(row.getByRole("switch")).toHaveCount(0);
  await row.getByRole("button", { name: "Ask camel-builder" }).click();
  await expect(page).toHaveURL(/\/(\?|$)/);
});

test("The public page: the bot, what it can do in a server, Add to Discord, Report; a link that stopped working", async ({ page }) => {
  await page.goto("/b/demo?fast");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("/mochi roll")).toBeVisible();
  await expect(page.getByText("Discord will show the name camelBot. That's normal, mochi runs on it.")).toBeVisible();
  await expect(page.getByText("The person who made mochi can see the messages it reads there.")).toBeVisible();
  // What it can do in a server starts open: the first thing, then each ability it asks for. People can fold it.
  const fold = page.locator("details");
  await expect(fold).toHaveAttribute("open", "");
  await expect(fold.getByText("3 permissions")).toBeVisible();
  await expect(fold.getByText("Read and send messages in the channels you pick")).toBeVisible();
  await expect(fold.getByText("Delete messages")).toBeVisible();
  await expect(fold.getByText("Read message history")).toBeVisible();
  await expect(page.getByText("Discord's screen asks you")).toHaveCount(0);
  await fold.getByText("3 permissions").click();
  await expect(fold.getByText("Delete messages")).toBeHidden();
  await expect(fold.getByText("Reads and sends messages, and 2 more.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add to Discord" })).toHaveAttribute("href", "/b/demo/add?t=mock-page");
  await expect(page.getByRole("link", { name: "Build your own bot." })).toHaveAttribute("href", "/b/demo/make");
  await page.getByRole("button", { name: "Report this bot" }).click();
  const report = page.getByRole("dialog", { name: "Report mochi" });
  await expect(report).toContainText("not mochi's maker");
  await expect(report.getByRole("button", { name: "Send report" })).toBeDisabled();
  // The radios are Discord's tiles: people press the row.
  await report.getByText("A scam or a fake giveaway").click();
  await expect(report.getByRole("radio", { name: "A scam or a fake giveaway" })).toBeChecked();
  await report.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByText("Thanks. The camelBots team will look at it.")).toBeVisible();

  await page.goto("/b/gone?fast");
  await expect(page.getByRole("heading", { name: "This link doesn't work anymore" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Make your own bot" })).toHaveAttribute("href", "/new?ref=public-link-off");
});

test("The public page: a bot that asks for nothing more says so in one line, with nothing to open", async ({ page }) => {
  await page.goto("/b/demo?fast&mockPublicAsks=none");
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
  await expect(page.getByText("Read and send messages in the channels you pick")).toBeVisible();
  await expect(page.locator("details")).toHaveCount(0);
  await expect(page.getByText(/\d permissions?$/)).toHaveCount(0);
});

test("The public page: with ten commands, Show 4 more brings the rest and moves the focus to the first it brought", async ({ page }) => {
  await page.goto("/b/demo?fast&mockPublicCommands=10");
  await expect(page.getByText("/mochi cmd6")).toBeVisible();
  await expect(page.getByText("/mochi cmd7")).toHaveCount(0);
  await page.getByRole("button", { name: "Show 4 more" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "/mochi cmd7" })).toBeFocused();
  await expect(page.getByText("/mochi cmd10")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Show \d+ more$/ })).toHaveCount(0);
});

test("Dashboard tab: the link card shows the link while it is on, and the way to Share while it is off", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard&mockPublic=mochi");
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  // The rows wait for the card the first time: when they show, it is already above them, so nothing jumps.
  await tab.getByRole("listitem").first().waitFor();
  expect(await tab.getByRole("heading", { name: "mochi's link" }).count()).toBe(1);
  await expect(tab.getByRole("heading", { name: "mochi's link" })).toBeVisible();
  await expect(tab.getByText("Post the link anywhere. Anyone who opens it can add mochi to their server.")).toBeVisible();
  await expect(tab.getByRole("link", { name: "Open mochi's page" })).toHaveAttribute("href", /\/b\/demo$/);
  await expect(tab.getByRole("textbox", { name: "mochi's link" })).toHaveValue(/\/b\/demo$/);
  await expect(tab.getByRole("button", { name: "Copy mochi's link" })).toBeVisible();

  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard");
  await expect(tab.getByRole("heading", { name: "A page anyone can open" })).toBeVisible();
  await expect(tab.getByText("on the Share tab to get a link you can post anywhere. Anyone who opens it can add mochi to their server.")).toBeVisible();
  await tab.getByRole("button", { name: "Open Share" }).click();
  const row = page.locator("#let-people-use");
  await expect(row.getByRole("switch", { name: "Anyone can add mochi" })).toBeVisible();
  await row.getByRole("switch", { name: "Anyone can add mochi" }).click();
  await page.getByRole("alertdialog", { name: "Let anyone add mochi?" }).getByRole("button", { name: "Turn on" }).click();
  await expect(row.getByRole("switch", { name: "Anyone can add mochi" })).toBeChecked();
  // The same link, read once: back on the Dashboard tab the card has it at once.
  await page.getByRole("tab", { name: "Dashboard" }).click();
  await expect(tab.getByRole("heading", { name: "mochi's link" })).toBeVisible();
});

test("Dashboard tab: no link card for an editor, even with a link on", async ({ page }) => {
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  // Sam's mochi, and you edit it.
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard&mockPublic=mochi&mockShared=bot_mochi&mockRole=collaborator");
  await expect(tab.getByRole("listitem").first()).toBeVisible();
  await expect(tab.getByRole("heading", { name: "mochi's link" })).toHaveCount(0);
  await expect(tab.getByRole("heading", { name: "A page anyone can open" })).toHaveCount(0);
  await expect(tab.getByRole("link", { name: /^Terms of Service/ })).toHaveCount(0);
});

test("Dashboard tab: on Camel's app the card has its Terms of Service and Privacy Policy, without the Developer Portal", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=dashboard&mockPublic=mochi");
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  await expect(tab.getByRole("heading", { name: "mochi's link" })).toBeVisible();
  await expect(tab.getByRole("link", { name: /^Terms of Service/ })).toHaveAttribute("href", /\/b\/demo\/terms$/);
  await expect(tab.getByRole("link", { name: /^Privacy Policy/ })).toHaveAttribute("href", /\/b\/demo\/privacy$/);
  await expect(tab.getByText("Ready-made terms, linked from mochi's page.")).toBeVisible();
  await expect(tab.getByText("Developer Portal")).toHaveCount(0);
  await expect(tab.getByText("Its address stays the same", { exact: false })).toHaveCount(0);
});

test("Dashboard tab: a bot on its own app has its page, its address for good, and where Discord wants its two texts", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=apps&fast&tab=dashboard");
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  await expect(tab.getByRole("heading", { name: "juniper's link" })).toBeVisible();
  await expect(tab.getByRole("textbox", { name: "juniper's link" })).toHaveValue(/\/b\/k3j9x0qz2m$/);
  await expect(tab.getByText("juniper's page on the web. Its address stays the same while it's on its own app.")).toBeVisible();
  await expect(tab.getByRole("button", { name: /Replace/ })).toHaveCount(0);
  await expect(tab.getByText("Ready-made terms. Discord asks for a link to these when you get juniper verified.")).toBeVisible();
  await expect(tab.getByText("Ready-made policy. Discord asks for a link to this too.")).toBeVisible();
  await expect(tab.getByText("In the Developer Portal, under General Information, paste the Terms link into “Terms of Service URL” and the Privacy link into “Privacy Policy URL”.")).toBeVisible();
  await expect(tab.getByRole("link", { name: "Open Developer Portal" })).toHaveAttribute("href", "https://discord.com/developers/applications/1300000000000000099/information");
  await expect(tab.getByRole("button", { name: "Copy link to Terms of Service" })).toBeVisible();
});

test("Dashboard tab: edit its Terms of Service, then go back to the ready-made one", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=apps&fast&tab=dashboard");
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  await tab.getByRole("button", { name: "Edit Terms of Service" }).click();
  const edit = page.getByRole("dialog", { name: "Edit Terms of Service" });
  await expect(edit).toContainText("Anyone can read this. It shows as plain text, with no links. A short line on its own becomes a heading.");
  await expect(edit).toContainText("Your link stays the same, and changes show on it right away. You're responsible for what you write here.");
  await expect(edit).toContainText("The ready-made one updates itself when you publish changes. You can go back to it anytime.");
  const field = edit.getByRole("textbox", { name: "Terms of Service" });
  // The ready-made one to start from, and nothing to save until it changes; no ready-made one to go back to yet.
  await expect(field).toHaveValue(/^Using juniper\n\njuniper is a Discord bot made with camelAI\./);
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await expect(edit.getByRole("button", { name: "Use the ready-made one" })).toHaveCount(0);

  // Past the cap: what to do, and no Save.
  await field.fill("x".repeat(20_001));
  await expect(edit.getByText("Shorten it to 20,000 characters. It has 20,001.")).toBeVisible();
  await expect(edit.getByRole("button", { name: "Save" })).toBeDisabled();
  await field.fill("x".repeat(19_000));
  await expect(edit.getByText("19,000 of 20,000 characters")).toBeVisible();

  await field.fill("House rules\n\nBe kind to juniper and to each other.");
  await edit.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Terms of Service saved")).toBeVisible();
  await expect(edit).toHaveCount(0);
  await expect(tab.getByText(/^Written by you\. Updated /)).toBeVisible();
  await expect(tab.getByText("Ready-made policy. Discord asks for a link to this too.")).toBeVisible();

  // Opened again: what's saved, and the ready-made one is a click away.
  await tab.getByRole("button", { name: "Edit Terms of Service" }).click();
  await expect(field).toHaveValue("House rules\n\nBe kind to juniper and to each other.");
  // Their text is deleted: asked first. Cancel keeps it.
  await edit.getByRole("button", { name: "Use the ready-made one" }).click();
  let ask = page.getByRole("alertdialog", { name: "Go back to the ready-made one?" });
  await expect(ask).toContainText("Your text is deleted. The ready-made one takes its place.");
  await ask.getByRole("button", { name: "Cancel" }).click();
  await expect(ask).toHaveCount(0);
  await expect(field).toHaveValue("House rules\n\nBe kind to juniper and to each other.");
  await edit.getByRole("button", { name: "Use the ready-made one" }).click();
  ask = page.getByRole("alertdialog", { name: "Go back to the ready-made one?" });
  await ask.getByRole("button", { name: "Use the ready-made one" }).click();
  await expect(page.getByText("The ready-made Terms of Service are back")).toBeVisible();
  await expect(edit).toHaveCount(0);
  await expect(tab.getByText("Ready-made terms. Discord asks for a link to these when you get juniper verified.")).toBeVisible();
  await expect(tab.getByText(/^Written by you/)).toHaveCount(0);
  // Opened again right after: the ready-made one, never the text from before.
  await tab.getByRole("button", { name: "Edit Terms of Service" }).click();
  await expect(field).toHaveValue(/^Using juniper\n\n/);
  await expect(edit.getByRole("button", { name: "Use the ready-made one" })).toHaveCount(0);
});

test("Dashboard tab: a page the team turned off says so, with no links", async ({ page }) => {
  await page.goto("/bots/bot_juniper?mock=apps&fast&tab=dashboard&mockPublicWhy=team_blocked");
  const tab = page.getByRole("region", { name: "Dashboard", exact: true });
  await expect(tab.getByRole("heading", { name: "juniper's page" })).toBeVisible();
  await expect(tab.getByText("The camelBots team turned off juniper's page, and its Terms of Service and Privacy Policy with it.", { exact: false })).toBeVisible();
  await expect(tab.getByRole("button", { name: /^Copy/ })).toHaveCount(0);
});


test("Share: disabled public links retain other-server removal", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublic=mochi&mockPublicServers=3&mockPublicAvailable=false");
  await page.getByRole("tab", { name: "Share" }).click();
  const row = page.locator("#let-people-use");
  await expect(row.getByRole("switch")).toHaveCount(0);
  await expect(row.getByRole("link", { name: "mochi's link" })).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Replace link" })).toHaveCount(0);
  await row.getByRole("button", { name: "In 3 other servers" }).click();
  const list = page.getByRole("dialog", { name: "Other servers" });
  await list.getByRole("listitem").first().getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await list.getByRole("button", { name: "Done" }).click();
  await expect(row.getByRole("button", { name: "In 2 other servers" })).toBeVisible();
});
