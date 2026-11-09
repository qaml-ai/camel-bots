import { expect, test } from "@playwright/test";

/**
 * A link anyone can post, for a bot on Camel's app (docs/design/public-add-link.md; src/pages/discord/bot/public-link.tsx
 * and src/pages/public-bot-page.tsx): turning it on asks first, the link and its other servers, Remove, Replace link,
 * turning it off; and the public page strangers see, its Report, and a link that stopped working.
 */

test("Settings: turn on mochi's link after reading what it means, copy it, then turn it off", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const row = page.locator("#let-people-use");
  const toggle = row.getByRole("switch", { name: "Anyone can add mochi" });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  const ask = page.getByRole("alertdialog", { name: "Let anyone add mochi?" });
  await expect(ask).toContainText("After that, it uses your credits.");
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

test("Settings: other servers are searchable and paged; Remove asks first; Replace link asks first", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublic=mochi&mockPublicServers=120");
  await page.getByRole("tab", { name: "Settings" }).click();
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
});

test("Settings: a bot without per-server storage says so, and Ask camel-builder opens the chat", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublicWhy=needs_server_storage");
  await page.getByRole("tab", { name: "Settings" }).click();
  const row = page.locator("#let-people-use");
  await expect(row).toContainText("First, mochi needs to keep each server's data separate.");
  await expect(row.getByRole("switch")).toHaveCount(0);
  await row.getByRole("button", { name: "Ask camel-builder" }).click();
  await expect(page).toHaveURL(/\/(\?|$)/);
});

test("The public page: the bot, what it asks for, Add to server, Report; a link that stopped working", async ({ page }) => {
  await page.goto("/b/demo?fast");
  await expect(page.getByRole("heading", { name: "mochi" })).toBeVisible();
  await expect(page.getByText("/mochi roll")).toBeVisible();
  await expect(page.getByText("It also asks for Manage Messages.")).toBeVisible();
  await expect(page.getByText("Discord's screen says camelBot")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add to server" })).toHaveAttribute("href", "/b/demo/add");
  await expect(page.getByRole("link", { name: "Make your own bot" })).toHaveAttribute("href", "/b/demo/make");
  await page.getByRole("button", { name: "Report" }).click();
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
});


test("Settings: disabled public links retain other-server removal", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockPublic=mochi&mockPublicServers=3&mockPublicAvailable=false");
  await page.getByRole("tab", { name: "Settings" }).click();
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
