import { expect, test, type Locator, type Page } from "@playwright/test";
import { inNewTab } from "./mock-discord";

/**
 * The owner's Dashboard tab on the bot page: the list of the bot's pages with who each is for, and the ways from it
 * into the chat with camel-builder. A page itself opens at full size (discord-bot-dashboard.spec.ts), in a new tab
 * as the row's arrow says: this tab stays on the bot's page, the way back.
 */

const open = async (page: Page, bot = "bot_mochi", extra = "") => {
  await page.goto(`/bots/${bot}?mock=seeded&fast${extra}`);
  await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
  return page.getByRole("region", { name: "Dashboard", exact: true });
};
const row = (region: Locator, title: string) => region.getByRole("listitem").filter({ hasText: title });
/** The chat's message box, once the chat has opened. */
const box = async (page: Page) => {
  await expect(page).toHaveURL(/\/$/);
  return page.getByRole("combobox", { name: "Message camel-builder" });
};

test("the list: each page with who it is for, and Add a page last", { tag: "@smoke" }, async ({ page }) => {
  const region = await open(page);
  await expect(region.getByRole("heading", { name: "Pages", exact: true })).toBeVisible();
  await expect(region.getByRole("listitem")).toHaveCount(3);
  await expect(row(region, "Leaderboard")).toContainText("Server members");
  await expect(row(region, "Tickets")).toContainText("Server admins");
  await expect(region.getByRole("listitem").last()).toContainText("Add a page");
  await expect(region.getByRole("listitem").last()).toContainText("Tell camel-builder what you want on it.");
  // All of it is live, and a bot with pages of its own gets no start card.
  await expect(region.getByText("Not live yet")).toHaveCount(0);
  await expect(region.getByText("Game night")).toHaveCount(0);
  await expect(region.getByRole("heading", { name: "Add pages to mochi's dashboard" })).toHaveCount(0);
});

test("a link to the tab's old name, ?tab=page, opens the Dashboard tab", async ({ page }) => {
  for (const tab of ["page", "dashboard"]) {
    await page.goto(`/bots/bot_mochi?mock=seeded&fast&tab=${tab}`);
    await expect(page.getByRole("tab", { name: "Dashboard", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("region", { name: "Dashboard", exact: true }).getByRole("listitem")).toHaveCount(3);
  }
});

test("a row opens its page at full size, as it is live", async ({ page }) => {
  const region = await open(page);
  const live = await inNewTab(page, () => row(region, "Leaderboard").getByRole("link").click());
  await expect(live).toHaveURL(/\/bots\/bot_mochi\/dashboard\?page=index$/);
  await expect(live.getByRole("heading", { name: "Leaderboard" }).first()).toBeVisible();
  await expect(live.getByRole("cell", { name: "@mika" })).toBeVisible();
  await expect(live.getByText("Preview of mochi's dashboard")).toHaveCount(0);
  // The tab it was opened from has not moved.
  await expect(page).toHaveURL(/\/bots\/bot_mochi\?/);
  await expect(region.getByRole("listitem")).toHaveCount(3);
});

test("a page that is only in the draft says Not live yet, and opens as the draft", async ({ page }) => {
  const region = await open(page, "bot_mochi", "&mockDraft=changed");
  await expect(region.getByRole("listitem")).toHaveCount(4);
  const night = row(region, "Game night");
  await expect(night).toContainText("Server admins");
  await expect(night).toContainText("Not live yet");
  await expect(row(region, "Leaderboard")).not.toContainText("Not live yet");
  await expect(row(region, "Tickets")).not.toContainText("Not live yet");
  const draft = await inNewTab(page, () => night.getByRole("link").click());
  await expect(draft).toHaveURL(/\/bots\/bot_mochi\/dashboard\?page=game-night&preview=true$/);
  await expect(draft.getByRole("heading", { name: "Preview of mochi's dashboard" })).toBeVisible();
  await expect(draft.getByText("Pick a night, and mochi posts the sign-up in your server.")).toBeVisible();
});

test("Edit and Add a page open the chat with the ask started", async ({ page }) => {
  let region = await open(page);
  // Each page has its own Edit.
  await expect(region.getByRole("button", { name: "Edit Leaderboard", exact: true })).toBeVisible();
  await region.getByRole("button", { name: "Edit Tickets", exact: true }).click();
  await expect(await box(page)).toHaveValue("@mochi On mochi's Tickets page, ");
  region = await open(page);
  await region.getByRole("button", { name: /^Add a page/ }).click();
  await expect(await box(page)).toHaveValue("@mochi Add a page to mochi's dashboard that ");
});

test("a bot with no page of its own: the start card, and the Settings page made for it", async ({ page }) => {
  let region = await open(page, "bot_quizzy");
  await expect(region.getByRole("heading", { name: "Add pages to quizzy's dashboard" })).toBeVisible();
  await expect(region.getByText("Pages your members and admins open on the web.", { exact: true })).toBeVisible();
  await expect(region.getByRole("listitem")).toHaveCount(1);
  const settings = row(region, "Settings");
  await expect(settings).toContainText("Server admins");
  await expect(settings).toContainText("Made for you from quizzy's settings.");
  await expect(settings).not.toContainText("Not live yet");
  // It is made from the bot's settings: nothing to edit here, and the start card already asks for a first page.
  await expect(settings.getByRole("button")).toHaveCount(0);
  await expect(region.getByText("Add a page", { exact: true })).toHaveCount(0);
  await region.getByRole("button", { name: "Suggest some pages", exact: true }).click();
  await expect(await box(page)).toHaveValue("@quizzy Suggest three pages for quizzy's dashboard.");
  region = await open(page, "bot_quizzy");
  await region.getByRole("button", { name: "Something else", exact: true }).click();
  await expect(await box(page)).toHaveValue("@quizzy Add a page to quizzy's dashboard that ");
});

test("a bot that was never published: its page is Not live yet, and opens as the draft", async ({ page }) => {
  const region = await open(page, "bot_penny");
  await expect(region.getByRole("heading", { name: "Add pages to penny's dashboard" })).toBeVisible();
  const settings = row(region, "Settings");
  await expect(settings).toContainText("Not live yet");
  await expect(settings).toContainText("Made for you from penny's settings.");
  const draft = await inNewTab(page, () => settings.getByRole("link").click());
  await expect(draft).toHaveURL(/\/bots\/bot_penny\/dashboard\?page=index&preview=true$/);
  await expect(draft.getByRole("heading", { name: "Preview of penny's dashboard" })).toBeVisible();
});

test("dark mode and keyboard: a row and its Edit take focus and Enter", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const region = await open(page);
  const edit = region.getByRole("button", { name: "Edit Leaderboard", exact: true });
  await edit.focus();
  await expect(edit).toBeFocused();
  const link = row(region, "Tickets").getByRole("link");
  await link.focus();
  await expect(link).toBeFocused();
  const tickets = await inNewTab(page, () => page.keyboard.press("Enter"));
  await expect(tickets).toHaveURL(/\/bots\/bot_mochi\/dashboard\?page=tickets$/);
  await expect(tickets.getByText("Ban appeal")).toBeVisible();
});
