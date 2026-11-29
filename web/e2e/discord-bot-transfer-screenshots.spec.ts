import { devices, expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Every state of transferring a bot's ownership (pages/discord/bot/transfer.tsx), at 1440×900 and on a phone
 * (390×844, touch), its dialogs, the notices (waiting, and how it ended) and the waiting state in Brazilian Portuguese
 * too, the keyboard's focus, and the username typed right and wrong. `SHOTS=1 SHOTS_DIR=<folder> npx playwright test
 * e2e/discord-bot-transfer-screenshots.spec.ts --project=screenshots --workers=1`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots/transfer";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

/** 32 characters, the most a name can have. */
const LONG_NAME = "the-dice-goblins-tavern-roll-bot";

type Device = "desktop" | "phone";
/** `SHOTS_ONLY=08c,09b`: take only the shots whose names start with these (the rest of the walk still runs). */
const ONLY = process.env.SHOTS_ONLY?.split(",").filter(Boolean);
const snap = (page: Page, device: Device) => async (name: string) => {
  if (ONLY && !ONLY.some((start) => name.startsWith(start))) return;
  // Toasts and tooltips settle, then the picture.
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${DIR}/${name}-${device}.png`, animations: "disabled" });
};
/** A bot's page, once it shows (its catalog first, in another language). */
async function go(page: Page, search: string, path = "/bots/bot_mochi", mock = "seeded") {
  await page.goto(`${path}?fast&mock=${mock}&${search}`);
  await expect(page.locator("main h2").first()).toBeVisible();
}
/** A tab, pressed as a person would (an address's tab takes the keyboard's focus, and its ring). */
const tab = async (page: Page, name: RegExp) => {
  await page.getByRole("tab", { name }).click();
  await page.mouse.move(0, 0);
};
const dialog = (page: Page) => page.getByRole("dialog");
/** Settings' transfer row, in the middle of the screen. */
async function toRow(page: Page) {
  await tab(page, /^Settings/);
  const row = page.locator("#transfer");
  await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
  return row;
}
/** Scrolls the page so `box` starts just under the sticky header. */
const reveal = (box: Locator) => box.evaluate((element) => window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY - 68));
/** Renames mochi in Settings, as a person would. */
async function rename(page: Page, name: string) {
  await tab(page, /^Settings/);
  const field = page.getByRole("textbox", { name: "Name" });
  await field.fill(name);
  await field.press("Enter");
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
}
/** The owner's dialog, from the Editors tab's button. */
async function ownerDialog(page: Page) {
  // The last tab, Editors, in any language.
  await page.getByRole("tab").last().click();
  await page.mouse.move(0, 0);
  await page.getByRole("tabpanel").getByRole("list").first().getByRole("button").click();
  await expect(dialog(page)).toBeVisible();
}
const typed = (box: Locator) => box.getByRole("textbox");
/** The dialog's middle scrolled to its end (the field, its words and what's under it in sight). */
const bottom = (page: Page) => dialog(page).locator(".overflow-y-auto").evaluate((element) => element.scrollTo(0, element.scrollHeight));

async function screens(page: Page, device: Device) {
  const shot = snap(page, device);
  const phone = device === "phone";

  // Its owner, with no editor yet: Settings' row and the Editors tab say how (and to someone moving accounts).
  await go(page, "");
  await toRow(page);
  await shot("01-settings-row-no-editors");
  await tab(page, /^Editors/);
  await shot("03b-editors-empty");

  // One editor: the row's Transfer, and the Editors tab's button on the owner's row.
  await go(page, "mockShared=bot_mochi");
  await toRow(page);
  await shot("02-settings-row-ready");
  await tab(page, /^Editors/);
  if (phone) await reveal(page.getByRole("tabpanel"));
  await shot("03-editors-owner");

  // The owner's dialog: who exactly, what changes, then the username typed wrong and right.
  await ownerDialog(page);
  await shot("04-owner-confirm");
  await typed(dialog(page)).fill("sam_x");
  await bottom(page);
  await shot("05-owner-confirm-typed-wrong");
  await typed(dialog(page)).fill("Sam_Rolls");
  await bottom(page);
  await shot("06-owner-confirm-typed-right");
  await dialog(page).getByRole("button", { name: "Send transfer" }).click();
  await expect(page.getByRole("dialog", { name: "Transfer sent" })).toBeVisible();
  await shot("09-owner-sent");
  await page.getByRole("button", { name: "Done" }).click();
  await expect(dialog(page)).toHaveCount(0);
  if (phone) await reveal(page.getByRole("tabpanel"));
  await shot("10-owner-waiting-editors");
  await tab(page, /^Activity/);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("10b-owner-waiting-notice");
  const row = await toRow(page);
  await shot("11-owner-waiting-settings-row");
  if (!phone) {
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator("[data-slot=rail-item]").filter({ has: page.getByRole("link", { name: /^mochi,/ }) }).hover();
    await expect(page.getByRole("tooltip")).toContainText("Waiting for Sam to become its owner");
    await shot("12-owner-waiting-rail-tooltip");
    await page.mouse.move(700, 600);
    // Cancel, and what's left: a toast, and the row's Transfer again.
    await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await row.getByRole("button", { name: /^Cancel the transfer/ }).click();
    await expect(page.getByText("Transfer to Sam canceled. Their link no longer works. You can send a new one now.")).toBeVisible();
    await shot("19b-owner-canceled");
  }

  // Several editors, each with what they'd need to do before accepting (in grey): anyone can be picked.
  await go(page, "mockShared=bot_mochi&mockEditors=2&mockSecrets&mockEditorProblems=mia_draws:name_taken,sam_rolls:voice_live");
  await ownerDialog(page);
  await shot("07-owner-pick-notes");
  await dialog(page).getByRole("radio", { name: /Sam/ }).check();
  await shot("07b-owner-pick-chosen");
  await dialog(page).getByRole("button", { name: "Next" }).click();
  await shot("08b-owner-confirm-secrets-and-wait-note");
  await dialog(page).getByRole("button", { name: "Back" }).click();
  await dialog(page).getByRole("radio", { name: /Mia/ }).check();
  await dialog(page).getByRole("button", { name: "Next" }).click();
  await shot("14-owner-confirm-note-name-taken");

  // After A→B→A: one key is the owner's own, one Sam added back when Sam owned it.
  await go(page, "mockShared=bot_mochi&mockSecrets&mockSecretsFrom=sam");
  await ownerDialog(page);
  await dialog(page).getByRole("list", { name: "What changes" }).getByText("1 more secret, added by someone else, also stays.", { exact: false }).scrollIntoViewIfNeeded();
  await shot("08c-owner-confirm-secrets-chain");

  // A 32-character bot name and a long display name.
  await go(page, "mockShared=bot_mochi&mockEditors=3");
  await rename(page, LONG_NAME);
  await ownerDialog(page);
  await dialog(page).getByRole("radio", { name: /Maximiliana/ }).check();
  await dialog(page).getByRole("button", { name: "Next" }).click();
  await typed(dialog(page)).fill("maximiliana.fernandes.albuquerq");
  await bottom(page);
  await shot("08-owner-confirm-long-names");

  // Waiting, with what the editor still needs to do: the notice in the warning colours, the row and Settings' row,
  // each with the owner's own way out.
  await go(page, "mockTransfer=outgoing&mockTransferProblems=name_taken");
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("13b-owner-waiting-problem-notice");
  await tab(page, /^Editors/);
  if (phone) await reveal(page.getByRole("tabpanel"));
  await shot("13-owner-waiting-problem-editors");
  if (!phone) {
    await toRow(page);
    await shot("13c-owner-waiting-problem-settings-row");
    // Waiting on a limit of Sam's: that they need to make room, never their numbers.
    await go(page, "mockTransfer=outgoing&mockTransferProblems=over_feeds");
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot("13d-owner-waiting-limit-notice");
  }

  if (!phone) {
    // Its own app, and Sam not on its team (the confirm step's one check for the editor chosen): the grey note.
    await go(page, "mockShared=bot_juniper&mockEditorProblems=sam_rolls:not_on_app_team", "/bots/bot_juniper", "apps");
    await ownerDialog(page);
    await expect(dialog(page)).toContainText("needs to be on Juniper's team");
    await shot("16-owner-confirm-note-not-on-app-team");
    // In the 7 days after it changed owner: Settings' row.
    await go(page, "mockShared=bot_mochi&mockTransferSoon");
    await toRow(page);
    await shot("17c-owner-too-soon-settings-row");
    // On its own Discord app: its app's line and the editor links that stop working.
    await go(page, "mockShared=bot_juniper&mockInvites=pending&mockMadeWithReturns", "/bots/bot_juniper", "apps");
    await ownerDialog(page);
    await shot("19-owner-confirm-own-app");
  }
  // The short steps, a card on a phone: the link's dialog in the 7 days after it changed owner, a refusal (5 a day),
  // and no editor yet.
  await go(page, "mockShared=bot_mochi&mockTransferSoon&open=transfer");
  await expect(dialog(page)).toBeVisible();
  await shot("17b-owner-too-soon-dialog");
  await go(page, "mockShared=bot_mochi&mockTransferRefuse=rate_limited");
  await ownerDialog(page);
  await typed(dialog(page)).fill("sam_rolls");
  await typed(dialog(page)).press("Enter");
  await expect(dialog(page).getByRole("textbox")).toHaveCount(0);
  await shot("17-owner-refused-rate-limited");
  await go(page, "open=transfer");
  await expect(dialog(page)).toBeVisible();
  await shot("18-owner-no-editors-dialog");
  // Discord didn't answer the app's team check: calm, above the buttons, and Send transfer sends it again.
  await go(page, "mockShared=bot_juniper&mockTransferRefuse=discord_unavailable", "/bots/bot_juniper", "apps");
  await ownerDialog(page);
  await typed(dialog(page)).fill("sam_rolls");
  await typed(dialog(page)).press("Enter");
  await expect(dialog(page).getByRole("alert")).toContainText("Discord didn't answer");
  await shot("17d-owner-discord-unavailable");

  // How its last transfer ended, told once on its page.
  for (const [outcome, name] of [["accepted", "50-owner-outcome-accepted"], ["declined", "51-owner-outcome-declined"], ["expired", "52-owner-outcome-expired"]] as const) {
    if (phone && outcome !== "accepted") continue;
    await go(page, `mockLastTransfer=${outcome}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await shot(name);
  }

  // The editor it's for (you're Sam, Rowan sends it): the red badge, the notice, the review.
  // Paid credits on, so its AI's use is set beside their daily free AI.
  await go(page, "mockTransfer=incoming&mockSecrets&mockEditors=2&mockCredits=200");
  await expect(page.locator("[data-slot=mention-badge]")).toBeVisible();
  await shot("20-recipient-page");
  if (!phone) {
    await page.locator("[data-slot=rail-item]").filter({ has: page.getByRole("link", { name: /^mochi,/ }) }).hover();
    await expect(page.getByRole("tooltip")).toContainText("Rowan wants to make you its owner");
    await shot("21-recipient-rail-tooltip");
    await page.mouse.move(700, 600);
  }
  await page.getByRole("button", { name: "Review" }).click();
  await expect(dialog(page)).toBeVisible();
  await shot("22-recipient-review");
  await dialog(page).getByRole("button", { name: "Accept" }).click();
  // No toast: the page, theirs now, says it once above the tabs.
  await expect(page.locator("[data-slot=transfer-notice]").filter({ hasText: "You're the owner of mochi now." })).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("25-recipient-accepted");

  await go(page, "mockTransfer=incoming-blocked&mockTransferProblems=name_taken,voice_live");
  await page.getByRole("button", { name: "Review" }).click();
  await shot("23-recipient-review-blocked");
  if (phone) {
    await bottom(page);
    await shot("23b-recipient-review-blocked-scrolled");
  }

  if (!phone) {
    await go(page, "mockShared=bot_juniper&mockTransfer=incoming&mockTransferCredits=0&mockMadeWithReturns", "/bots/bot_juniper", "apps");
    await page.getByRole("button", { name: "Review" }).click();
    await shot("22c-recipient-review-own-app");
    // Limits, with this bot's share and the editor's own counts (apps: an own-app bot's).
    await go(page, "mockShared=bot_juniper&mockTransfer=incoming-blocked&mockTransferProblems=over_feeds,over_apps", "/bots/bot_juniper", "apps");
    await page.getByRole("button", { name: "Review" }).click();
    await shot("23c-recipient-review-blocked-limits");
    // The cap for other people's servers and DMs.
    await go(page, "mockTransfer=incoming-blocked&mockTransferProblems=over_feeds,over_twitch&mockTransferScope=others");
    await page.getByRole("button", { name: "Review" }).click();
    await shot("23d-recipient-review-limits-others");
    await go(page, "mockTransfer=incoming");
    await page.getByRole("button", { name: "Review" }).click();
    await dialog(page).getByRole("button", { name: "Decline" }).click();
    await expect(page.getByText("You declined. mochi stays with Rowan.")).toBeVisible();
    await shot("26-recipient-declined");
  }
  // Ended while they looked (Rowan canceled), and from its link after it ran out: why, in a card on a phone.
  await go(page, "mockTransfer=incoming&mockTransferAccept=ended");
  await page.getByRole("button", { name: "Review" }).click();
  await dialog(page).getByRole("button", { name: "Accept" }).click();
  await expect(page.getByRole("dialog", { name: "This transfer isn't open anymore" })).toContainText("Rowan canceled this transfer.");
  await shot("24-recipient-review-ended-canceled");
  await go(page, "mockLastTransfer=incoming-expired&open=transfer");
  await expect(page.getByRole("dialog", { name: "This transfer isn't open anymore" })).toContainText("This transfer ran out on");
  await shot("24b-recipient-link-ended-expired");
  await go(page, "mockTransfer=incoming");
  await tab(page, /^Editors/);
  if (phone) await reveal(page.getByRole("tabpanel"));
  await shot("27-recipient-editors-tab");

  // Who changed what, its owner's view: each of the four rows.
  await go(page, "mockShared=bot_mochi&mockHistory=transfers");
  await tab(page, /^Editors/);
  await page.getByRole("tabpanel").getByRole("button", { name: "Who changed what" }).click();
  await expect(page.getByRole("dialog", { name: "Who changed what" })).toContainText("Sam declined the transfer from Rowan");
  await shot("28-history-transfers");

  if (phone) {
    // The keyboard up (the screen it leaves is 480 high): the footer stays above it, the field in sight.
    await go(page, "mockShared=bot_mochi");
    await ownerDialog(page);
    await typed(dialog(page)).focus();
    await page.setViewportSize({ width: 390, height: 480 });
    await page.keyboard.type("sam_r");
    await shot("36-owner-confirm-keyboard-up");
    await page.setViewportSize({ width: 390, height: 844 });
  } else {
    // The keyboard's focus: a radio row, Next, the field, the red button, then the review (on the dialog itself as it
    // opens, never on Accept), Accept, and back on Review after Escape.
    await go(page, "mockShared=bot_mochi&mockEditors=3");
    const settings = await toRow(page);
    await settings.getByRole("button", { name: "Transfer", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeFocused();
    // The subtitle's link, then the first row (none is chosen), then Down to the next.
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Add them as an editor first." })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("radio", { name: /Sam/ })).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(dialog(page).getByRole("radio", { name: /Mia/ })).toBeFocused();
    await shot("29-focus-pick-radio-keyboard");
    // Cancel, then Next.
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Next" })).toBeFocused();
    await shot("30-focus-pick-next-keyboard");
    // Next: the new step's title, then the field.
    await page.keyboard.press("Enter");
    await expect(dialog(page).getByRole("heading", { name: "Transfer ownership" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(typed(dialog(page))).toBeFocused();
    await shot("31-focus-confirm-field-keyboard");
    // Enter with a wrong username sends nothing; typed right, Back and then Send transfer.
    await page.keyboard.type("mia_draw");
    await page.keyboard.press("Enter");
    await expect(typed(dialog(page))).toBeFocused();
    await page.keyboard.type("s");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Send transfer" })).toBeFocused();
    await shot("32-focus-confirm-send-keyboard");
    await go(page, "mockTransfer=incoming");
    await page.getByRole("button", { name: "Review" }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeFocused();
    await shot("33a-focus-review-opened-keyboard");
    // Tab by Tab to Accept: the ×, then Decline, then Accept.
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Decline" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Accept" })).toBeFocused();
    await shot("33-focus-review-accept-keyboard");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Review" })).toBeFocused();
    await shot("34-focus-back-on-review-keyboard");
  }

  // Brazilian Portuguese: the owner's dialog (typed wrong, then right), sent and waiting; the notice, the review and the
  // accepted notice; how it ended.
  await go(page, "mockShared=bot_mochi&mockSecrets&lang=pt-BR");
  await ownerDialog(page);
  await typed(dialog(page)).fill("mochi");
  await bottom(page);
  await shot("40b-ptbr-owner-confirm-typed-wrong");
  await typed(dialog(page)).fill("sam_rolls");
  // The field and its words in sight, as typing in it would leave them.
  await bottom(page);
  await shot("40-ptbr-owner-confirm");
  await dialog(page).locator("button[type=submit]").click();
  await expect(dialog(page).locator("button[type=submit]")).toHaveCount(0);
  await shot("43-ptbr-owner-sent");
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  if (phone) await reveal(page.getByRole("tabpanel"));
  await shot("44-ptbr-owner-waiting-editors");
  await go(page, "mockTransfer=incoming&mockSecrets&lang=pt-BR");
  await shot("41-ptbr-recipient-notice");
  await page.locator("[data-slot=transfer-notice]").first().getByRole("button").click();
  await expect(dialog(page)).toBeVisible();
  await shot("42-ptbr-recipient-review");
  await dialog(page).locator("button.min-w-28").click();
  await expect(page.locator("[data-slot=transfer-notice]")).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("46-ptbr-recipient-accepted-notice");
  await go(page, "mockLastTransfer=declined&lang=pt-BR");
  await page.evaluate(() => window.scrollTo(0, 0));
  await shot("45-ptbr-owner-outcome-declined");

  // Rowan, an editor after giving mochi away: the secrets they added, theirs to remove.
  // Back in English (the language chosen above stays).
  await go(page, "mockLastTransfer=accepted&mockSecrets&lang=en");
  await tab(page, /^Settings/);
  const added = page.getByText("Secrets you added", { exact: true });
  await added.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await shot("53-editor-secrets-you-added");
  // Their secrets leave with them: said before Leave, and (Sam owning it) before Remove.
  await tab(page, /^Editors/);
  await page.getByRole("tabpanel").getByRole("button", { name: "Leave mochi" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await shot("55-editor-leave-secrets");
  await go(page, "mockLastTransfer=incoming-accepted&mockSecrets");
  await tab(page, /^Editors/);
  await page.getByRole("tabpanel").getByRole("button", { name: "Remove Rowan" }).click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await shot("54-owner-remove-editor-secrets");

  // Last (its clock stays): a transfer sent at 00:30 ends at 00:30, so its day comes with the time.
  await page.clock.install({ time: new Date(2026, 10, 28, 0, 30) });
  await go(page, "mockShared=bot_mochi&open=transfer");
  await typed(dialog(page)).fill("sam_rolls");
  await dialog(page).getByRole("button", { name: "Send transfer" }).click();
  await expect(page.getByRole("dialog", { name: "Transfer sent" })).toContainText("12:30");
  await shot("09b-owner-sent-early-hours");
}

test("transfer screens at 1440", async ({ page }) => {
  test.setTimeout(600_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await screens(page, "desktop");
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2, userAgent: devices["Pixel 7"].userAgent });
  test("transfer screens at 390", async ({ page }) => {
    test.setTimeout(600_000);
    await screens(page, "phone");
  });
});
