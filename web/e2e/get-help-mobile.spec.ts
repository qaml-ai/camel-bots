import { expect, test, type Page } from "@playwright/test";

/** Get help on a phone: the modal is full screen, as Discord mobile's are, and everything in it fits at 390. */

test.use({ viewport: { width: 390, height: 844 } });

const rail = (page: Page) => page.getByRole("navigation", { name: "camel-builder and your bots" });
const dialog = (page: Page) => page.getByRole("dialog");
const noSideScroll = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
/** Nothing in the dialog runs past its right edge. */
const fitsAcross = (page: Page) =>
  dialog(page).evaluate((modal) => {
    const edge = modal.getBoundingClientRect().right;
    return [...modal.querySelectorAll("*")].filter((element) => element.getBoundingClientRect().right > edge + 0.5).map((element) => element.outerHTML.slice(0, 80));
  });

test("phone: full screen, the code pasted, sent without an email, and the success screen fits", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockEmail=none");
  await rail(page).getByRole("button", { name: "Get help" }).tap();
  const modal = dialog(page);
  await expect(modal.getByRole("heading", { name: "Get help" })).toBeVisible();
  // The whole screen, no rounded window (once it has zoomed in).
  await expect.poll(() => modal.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  expect(await fitsAcross(page)).toEqual([]);
  // No tooltip left behind by the tap.
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  // Its footer stays on screen while the middle scrolls.
  await expect(modal.getByRole("button", { name: "Send request" })).toBeInViewport();

  await modal.getByRole("combobox", { name: "What do you need help with?" }).tap();
  await page.getByRole("option", { name: "Adding a bot to Discord" }).tap();
  await modal.getByText("It's slowing me down").tap();
  await modal.getByRole("textbox", { name: "What's going on?" }).fill("I can't find where to add mochi to my server.");

  // Adding an email, the code pasted (as from the email app).
  await modal.getByRole("button", { name: "Add email" }).tap();
  await modal.getByRole("textbox", { name: "Email address" }).fill("pat.with.a.rather.long.address@example.com");
  await modal.getByRole("button", { name: "Send code" }).tap();
  const boxes = modal.getByRole("group", { name: "6-digit code" }).getByRole("textbox");
  await expect(boxes.first()).toBeFocused();
  await expect(boxes.first()).toHaveAttribute("inputmode", "numeric");
  await expect(boxes.first()).toHaveAttribute("autocomplete", "one-time-code");
  expect(await fitsAcross(page)).toEqual([]);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.evaluate(() => navigator.clipboard.writeText("123456"));
  await boxes.nth(2).focus();
  await page.keyboard.press("ControlOrMeta+V");
  for (const [index, digit] of [..."123456"].entries()) await expect(boxes.nth(index)).toHaveValue(digit);
  // Cancel instead: back to B, and the request goes without an email.
  await modal.getByRole("button", { name: "Use a different email" }).tap();
  await modal.getByRole("button", { name: "Cancel", exact: true }).first().tap();
  await expect(modal.getByRole("button", { name: "Add email" })).toBeVisible();
  await modal.getByRole("button", { name: "Send request" }).tap();

  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(modal).toContainText("so we'll reply in your camel-builder chat");
  await expect(modal).toContainText("mention request ID HR-7KQ2");
  await expect.poll(() => modal.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  expect(await fitsAcross(page)).toEqual([]);
  for (const name of ["Done", "Add an email for next time", "Join the camelAI Discord"]) await expect(modal.getByRole(name.startsWith("Join") ? "link" : "button", { name })).toBeInViewport();
  await noSideScroll(page);
  await modal.getByRole("button", { name: "Done" }).tap();
  await expect(modal).toBeHidden();
});

test("phone: My account's email row confirms an address and its dialog fits", async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockEmail=none");
  await rail(page).getByRole("button", { name: "Rowan: your account" }).tap();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).tap();
  await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("link", { name: "My account" }).tap();
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await settings.getByRole("button", { name: "Email Add email" }).tap();
  const yours = page.getByRole("dialog", { name: "Your email" });
  await yours.getByRole("textbox", { name: "Email address" }).fill("pat@example.com");
  await yours.getByRole("button", { name: "Send code" }).tap();
  await yours.getByRole("textbox", { name: "Digit 1 of 6" }).fill("123456");
  await yours.getByRole("button", { name: "Confirm" }).tap();
  await expect(yours.getByText("Email confirmed.")).toBeVisible();
  // A small dialog: not full screen, and within it.
  const box = (await yours.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(await fitsAcross(page)).toEqual([]);
  await yours.getByRole("button", { name: "Done" }).tap();

  const email = settings.getByRole("button", { name: "Email pat@example.com" });
  await expect(email).toBeVisible();
  await expect(email).toBeFocused();
  const row = (await email.boundingBox())!;
  expect(row.x + row.width).toBeLessThanOrEqual(390);
  await email.tap();
  await expect(yours.getByText("We'll reply to pat@example.com")).toBeVisible();
  await noSideScroll(page);
});

test("phone: before the first bot, /new's Get help opens full screen and sends without an email", async ({ page }) => {
  await page.goto("/?mock=empty&fast&mockEmail=none");
  await expect(page).toHaveURL(/\/new$/);
  await expect(rail(page)).toBeHidden();
  const help = page.getByRole("main").locator("header").getByRole("button", { name: "Get help" });
  await expect(help).toBeInViewport();
  await noSideScroll(page);
  await help.tap();
  const modal = dialog(page);
  await expect(modal.getByRole("heading", { name: "Get help" })).toBeVisible();
  await expect.poll(() => modal.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await modal.getByRole("combobox", { name: "What do you need help with?" }).tap();
  await page.getByRole("option", { name: "camel-builder got stuck" }).tap();
  await modal.getByRole("textbox", { name: "What's going on?" }).fill("I don't know what to type to make my first bot.");
  await modal.getByRole("button", { name: "Send request" }).tap();
  await expect(modal.getByRole("heading", { name: "Request sent" })).toBeVisible();
  await expect(modal).toContainText("so we'll reply in your camel-builder chat");
  await expect(modal).toContainText("HR-7KQ2");
  expect(await fitsAcross(page)).toEqual([]);
  await modal.getByRole("button", { name: "Done" }).tap();
  await expect(modal).toBeHidden();
  await expect(page.getByRole("tooltip")).toHaveCount(0);

  // With bots, the rail steps aside on a phone while making one: the header has Get help beside Close.
  await page.goto("/new?mock=seeded&fast");
  await expect(rail(page)).toBeHidden();
  await expect(page.getByRole("main").locator("header").getByRole("button", { name: "Get help" })).toBeVisible();
  await expect(page.getByRole("main").locator("header").getByRole("link", { name: "Close" })).toBeVisible();
});
