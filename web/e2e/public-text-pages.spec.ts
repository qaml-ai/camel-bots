import { expect, test } from "@playwright/test";

/**
 * A bot's Terms of Service and Privacy Policy, for anyone (src/pages/public-bot-text-page.tsx): the ready-made texts
 * on Camel's app and on a bot's own app, its owner's own text (plain text, said to be theirs), the way between them
 * and back to its page, Report from them, and a link that stopped working. In `?mock=apps`, juniper (on its own app)
 * has the page /b/k3j9x0qz2m.
 */

test("The ready-made Terms and Privacy Policy on Camel's app, from its page and back", async ({ page }) => {
  await page.goto("/b/demo?fast");
  await page.getByRole("link", { name: "Terms of Service" }).click();
  await expect(page).toHaveURL(/\/b\/demo\/terms$/);
  await expect(page.getByRole("heading", { name: "Terms of Service", level: 1 })).toBeVisible();
  await expect(page.getByText("Last updated November 10, 2026")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Using mochi", level: 2 })).toBeVisible();
  await expect(page.getByText("mochi is a Discord bot made with camelAI. By using it you agree to these terms.")).toBeVisible();
  await expect(page.getByText("Written by")).toHaveCount(0);
  // "Privacy Policy" in the Terms opens the bot's own.
  await expect(page.getByRole("article").getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("article").getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/b/demo/privacy");
  await expect(page).toHaveTitle("Terms of Service · mochi");
  const tabs = page.getByRole("navigation", { name: "Terms and Privacy" });
  await expect(tabs.getByRole("link", { name: "Terms" })).toHaveAttribute("aria-current", "page");

  await tabs.getByRole("link", { name: "Privacy" }).click();
  await expect(page).toHaveURL(/\/b\/demo\/privacy$/);
  await expect(page.getByRole("heading", { name: "Privacy Policy", level: 1 })).toBeVisible();
  await expect(tabs.getByRole("link", { name: "Privacy" })).toHaveAttribute("aria-current", "page");
  await expect(tabs.getByRole("link", { name: "Terms" })).not.toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "What mochi sees", level: 2 })).toBeVisible();
  await expect(page.getByText("It can read past messages in the channels it works in.", { exact: false })).toBeVisible();
  await expect(page.getByText("If you add mochi to a server, its maker and people they let edit it see the server's name and your Discord name.", { exact: false })).toBeVisible();
  // Our own Privacy Policy is its one link.
  await expect(page.getByRole("article").getByRole("link")).toHaveCount(1);
  await expect(page.getByRole("link", { name: "camelai.com/bot/privacy" })).toHaveAttribute("href", "https://camelai.com/bot/privacy");

  // The footer has both and Report this bot, which says which page it came from.
  const footer = page.getByRole("navigation", { name: "About this page" });
  await expect(footer.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/b/demo/terms");
  await footer.getByRole("button", { name: "Report this bot" }).click();
  const report = page.getByRole("dialog", { name: "Report mochi" });
  await report.getByText("Spam").click();
  await report.getByRole("button", { name: "Send report" }).click();
  await expect(page.getByText("Thanks. The camelBots team will look at it.")).toBeVisible();
  expect(await page.evaluate(() => (window as { mockPublicReport?: unknown }).mockPublicReport)).toEqual({ code: "demo", reason: "spam", page: "privacy" });

  await page.getByRole("link", { name: "Back to mochi" }).click();
  await expect(page).toHaveURL(/\/b\/demo$/);
  await expect(page.getByRole("heading", { name: "mochi", level: 1 })).toBeVisible();
});

test("Its owner's text: plain text with headings, said to be theirs under the date, never a link", async ({ page }) => {
  await page.goto("/b/demo/privacy?fast&mockPublicTexts=edited");
  await expect(page.getByRole("heading", { name: "Privacy Policy", level: 1 })).toBeVisible();
  await expect(page.getByText("Last updated November 9, 2026")).toBeVisible();
  // Under the date, and again after the last of their words.
  await expect(page.getByText("Written by mochi's maker, not camelAI.")).toHaveCount(2);
  for (const heading of ["Dice Goblins privacy notice", "What we keep", "What we never do", "Questions"]) {
    await expect(page.getByRole("heading", { name: heading, level: 2 })).toBeVisible();
  }
  // The address lines and the list stay lines of their paragraph.
  await expect(page.getByRole("heading", { name: "Dice Goblins LLC" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "- No ads" })).toHaveCount(0);
  await expect(page.getByText("https://dicegoblins.gg/privacy", { exact: false })).toBeVisible();
  await expect(page.getByRole("article").getByRole("link")).toHaveCount(0);
  // None of our ready-made words.
  await expect(page.getByText("camelAI hosts mochi.")).toHaveCount(0);

  await page.getByRole("navigation", { name: "Terms and Privacy" }).getByRole("link", { name: "Terms" }).click();
  // Markdown from an AI chat: its words, without the marks.
  for (const heading of ["Rules for using mochi", "1. Be kind", "2. No cheating", "Changes"]) {
    await expect(page.getByRole("heading", { name: heading, level: 2 })).toBeVisible();
  }
  await expect(page.getByRole("article").getByRole("listitem")).toHaveText(["Rolls are random.", "Trying to break the dice gets you taken off the scoreboard."]);
  await expect(page.getByText("Last updated: November 8, 2026")).toBeVisible();
  await expect(page.getByRole("article").getByText(/\*\*|^#/)).toHaveCount(0);
  await expect(page.getByRole("article").getByRole("link")).toHaveCount(0);
  await expect(page.getByText("Written by mochi's maker, not camelAI.")).toHaveCount(2);
});

test("On its own app: the Privacy Policy and About page say what's true there", async ({ page }) => {
  await page.goto("/b/k3j9x0qz2m/privacy?mock=apps&fast");
  await expect(page.getByRole("heading", { name: "Privacy Policy", level: 1 })).toBeVisible();
  await expect(page.getByText("Its maker, and people they let edit it, see the names of the servers juniper is in.", { exact: false })).toBeVisible();
  await expect(page.getByText("If you add juniper to a server", { exact: false })).toHaveCount(0);
  await expect(page.getByText("It can receive DMs you send it.", { exact: false })).toBeVisible();

  await page.getByRole("link", { name: "Back to juniper" }).click();
  await expect(page.getByRole("heading", { name: "juniper", level: 1 })).toBeVisible();
  await expect(page.getByText("Discord will show juniper's own name. You need the Manage Server permission. It works in every channel it can see.")).toBeVisible();
  await expect(page.getByText("To take it out, remove it in Server Settings, under Integrations, like any other app.", { exact: false })).toBeVisible();
  await expect(page.getByText("Discord will show the name camelBot")).toHaveCount(0);
  await expect(page.getByText("/camel remove")).toHaveCount(0);
  await expect(page.getByText("Read and send messages in every channel it can see")).toBeVisible();
  await expect(page.getByText("the channels you pick", { exact: false })).toHaveCount(0);
  await expect(page.getByText("/roll", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Add to Discord" })).toHaveAttribute("href", "/b/k3j9x0qz2m/add");
  await expect(page.getByRole("link", { name: "Privacy Policy" })).toHaveAttribute("href", "/b/k3j9x0qz2m/privacy");
});

test("A link that stopped working is the calm card on its Terms and Privacy too", async ({ page }) => {
  await page.goto("/b/gone/terms?fast");
  await expect(page.getByRole("heading", { name: "This link doesn't work anymore" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Make your own bot" })).toHaveAttribute("href", "/new?ref=public-link-off");
  await expect(page.getByRole("button", { name: "Report this bot" })).toHaveCount(0);
  await page.goto("/b/gone/privacy?fast");
  await expect(page.getByRole("heading", { name: "This link doesn't work anymore" })).toBeVisible();
});

test("On a phone: one column, nothing wider than the screen, and the footer's links big enough to tap", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/b/demo/privacy?fast&mockPublicTexts=edited");
  await expect(page.getByRole("heading", { name: "Privacy Policy", level: 1 })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const report = page.getByRole("navigation", { name: "About this page" }).getByRole("button", { name: "Report this bot" });
  expect((await report.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});
