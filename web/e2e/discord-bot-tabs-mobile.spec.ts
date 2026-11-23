import { expect, test, type Page } from "@playwright/test";

/** The Discord-style bot page's tabs and the Switch app picker on a phone: all of it fits at 375 px. */

test.use({ viewport: { width: 375, height: 812 } });

const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
const open = async (page: Page, bot: string, scenario: string, tab: string) => {
  await page.goto(`/bots/${bot}?mock=${scenario}&fast`);
  await page.getByRole("tab", { name: tab }).tap();
  return page.getByRole("tabpanel");
};

test("phone: Versions with a roll back to confirm, and Channels", async ({ page }) => {
  let panel = await open(page, "bot_quizzy", "seeded", "Versions");
  await panel.getByRole("button", { name: "Roll back" }).first().tap();
  await expect(page.getByRole("group", { name: "Roll back to version 2?" })).toBeVisible();
  await noSideScroll(page);
  panel = await open(page, "bot_juniper", "apps", "Channels");
  await expect(panel.getByRole("region", { name: "How people use it" })).toBeVisible();
  await noSideScroll(page);
});

test("phone: Settings, on Camel's app and on its own", async ({ page }) => {
  let panel = await open(page, "bot_mochi", "seeded", "Settings");
  // A row's window is the whole screen, with a back arrow.
  await panel.getByRole("button", { name: "Pause, download or delete" }).tap();
  const more = page.getByRole("dialog", { name: "Pause, download or delete" });
  await expect(more.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
  await noSideScroll(page);
  await more.getByRole("button", { name: "Close window" }).tap();
  await expect(more).toHaveCount(0);
  // The name's bar fits one line: its short words and "Save".
  await panel.getByLabel("Name", { exact: true }).fill("Mochi Two");
  const bar = panel.locator(".dash-save-bar");
  await expect(bar.getByRole("button", { name: "Save", exact: true })).toBeVisible();
  await expect(bar.getByText("Unsaved changes.", { exact: true })).toBeVisible();
  const lines = await bar.evaluate((element) => {
    const text = element.querySelector(".dash-save-text")!.getBoundingClientRect();
    const acts = element.querySelector(".dash-save-acts")!.getBoundingClientRect();
    return acts.top < text.bottom;
  });
  expect(lines).toBe(true);
  await noSideScroll(page);
  // The Look in Discord window: its server list never runs off the screen.
  await panel.getByRole("button", { name: "Reset", exact: true }).tap();
  await panel.getByRole("button", { name: "Look in Discord", exact: true }).tap();
  const look = page.getByRole("dialog", { name: "Look in Discord" });
  await expect(look.getByRole("listitem").first()).toBeVisible();
  expect(await look.locator(".dash-window-body").evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await look.getByRole("button", { name: "Close window" }).tap();
  panel = await open(page, "bot_juniper", "apps", "Settings");
  await panel.getByRole("button", { name: "More profile options" }).tap();
  const profile = page.getByRole("dialog", { name: "More profile options" });
  await profile.getByLabel("About me").fill("I welcome people.");
  await expect(profile.locator(".dash-save-bar").getByRole("button", { name: "Save", exact: true })).toBeVisible();
  await noSideScroll(page);
  await profile.locator(".dash-save-bar").getByRole("button", { name: "Reset", exact: true }).tap();
  await profile.getByRole("button", { name: "Close window" }).tap();
  await expect(panel.getByRole("button", { name: "Turn it on" })).toBeVisible();
  await noSideScroll(page);
  await panel.getByRole("button", { name: "More for Juniper" }).tap();
  await expect(page.getByRole("menuitem", { name: "Update from Discord" })).toBeVisible();
  await noSideScroll(page);
});

test("phone: the Switch app picker, each step", async ({ page }) => {
  const panel = await open(page, "bot_mochi", "apps", "Settings");
  await panel.getByRole("button", { name: "Change" }).tap();
  const dialog = page.getByRole("dialog", { name: "Switch mochi's app" });
  await dialog.getByRole("radio", { name: /^Sprocket/ }).tap();
  await expect(dialog.getByLabel("Bot token")).toBeVisible();
  await noSideScroll(page);
  // Connect another app, once there's room: its token field, in its row.
  await dialog.getByRole("button", { name: "Disconnect Waffles…" }).tap();
  await dialog.getByRole("group", { name: "Disconnect Waffles?" }).getByRole("button", { name: "Disconnect", exact: true }).tap();
  await dialog.getByRole("radio", { name: /^Connect your own app/ }).tap();
  await expect(dialog.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
  await noSideScroll(page);
  await dialog.getByRole("radio", { name: /^Pebble/ }).tap();
  // The footer stays in view while the list scrolls.
  await expect(dialog.getByRole("button", { name: "Continue" })).toBeInViewport();
  await dialog.getByRole("button", { name: "Continue" }).tap();
  await expect(dialog.getByText("Switch mochi to Pebble?")).toBeVisible();
  await noSideScroll(page);
  await dialog.getByRole("button", { name: "Switch to Pebble" }).tap();
  await expect(dialog.getByText("Add Pebble to these servers so it can answer there:")).toBeVisible();
  await noSideScroll(page);
});
