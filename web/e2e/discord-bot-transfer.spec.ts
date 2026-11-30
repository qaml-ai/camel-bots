import { expect, test, type Page } from "@playwright/test";

/**
 * Transferring a bot's ownership (pages/discord/bot/transfer.tsx, src/api/bot-transfers.ts): its owner sends it to one
 * of its editors from Settings or the Editors tab, sees exactly who (from → to), reads what changes and types the new
 * owner's username (what the editor will need to do first is a grey note, never a dead end); it waits, with Copy link
 * and Cancel transfer; the editor it's for sees a red badge and a notice, reviews it and accepts or declines; afterwards
 * its owner is told once how it ended, and the editor's link says why it closed.
 */

const open = (page: Page, search: string) => page.goto(`/bots/bot_mochi?mock=seeded&fast${search}`);
/** The notice above the tabs with these words (its words are a live region; its buttons sit beside them). */
const notice = (page: Page, words: string | RegExp) => page.locator("[data-slot=transfer-notice]").filter({ hasText: words });
/** A read of what changed elsewhere: the data is stale after 15 seconds, and the page coming back into view reads it. */
async function lookAgain(page: Page) {
  await page.clock.fastForward(16_000);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
}
/** The owner's own row's Transfer ownership, in the Editors tab. */
const fromEditors = async (page: Page) => {
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await page.getByRole("tabpanel").getByRole("list", { name: "Owner" }).getByRole("button", { name: "Transfer ownership" }).click();
};

test("no editors yet: Settings' row says to add one first (moving accounts too), and Add an editor opens that dialog", async ({ page }) => {
  await open(page, "&tab=settings");
  const row = page.locator("#transfer");
  await expect(row).toContainText("Transfer ownership");
  await expect(row).toContainText("Moving to a new Discord account? Add that account as an editor, then transfer mochi to it.");
  await row.getByRole("button", { name: "Add an editor" }).click();
  // Under the dialog (hidden from the accessibility tree while it's open).
  await expect(page.getByRole("tab", { name: /^Editors/, includeHidden: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("dialog", { name: "Add an editor" })).toBeVisible();
});

test("owner: who exactly, what changes, their username typed to confirm, then it waits with the link, and Cancel transfer", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi");
  await fromEditors(page);
  const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(dialog).toBeFocused();
  await expect(dialog).toContainText("mochi stays yours until Sam accepts.");
  await expect(dialog).toContainText("@rowan");
  await expect(dialog).toContainText("@sam_rolls");
  const changes = dialog.getByRole("list", { name: "What changes" });
  await expect(changes.getByRole("listitem")).toHaveText([
    "Sam becomes the owner of mochi.",
    "You stay an editor and can still build and publish it. Only Sam can delete it or change its editors and secrets, and they can remove you.",
    "Its AI uses Sam's free AI and credits, not yours.",
    "Its Discord servers, settings, data and code go with it.",
  ]);
  await expect(dialog).toContainText("Once Sam accepts, you can't undo this. Only they could give it back, and not for 7 days.");
  const send = dialog.getByRole("button", { name: "Send transfer" });
  // Tied to the person: their username, and who it goes to.
  const field = dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" });
  await expect(send).toBeDisabled();
  // The bot's name isn't it: the person is.
  await field.fill("mochi");
  await expect(dialog.getByRole("alert")).toHaveText("That's not Sam's username. Type sam_rolls.");
  await expect(send).toBeDisabled();
  // Any case, an @ before it.
  await field.fill("@Sam_Rolls");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await send.click();
  const sent = page.getByRole("dialog", { name: "Transfer sent" });
  await expect(sent).toContainText(/mochi stays yours until Sam accepts\. If they don't, the transfer ends \w/);
  await expect(sent).toContainText("Sam will see it on camelBots. You can also send them this link. It only opens for them.");
  await expect(sent.getByRole("textbox", { name: "The link for Sam" })).toHaveValue(/\/bots\/bot_mochi\?open=transfer$/);
  // A result, in the middle of the screen again (the steps before it kept their top edge).
  await expect.poll(async () => { const box = (await sent.boundingBox())!; return Math.round(box.y + box.height / 2); }).toBeGreaterThanOrEqual(449);
  await expect.poll(async () => { const box = (await sent.boundingBox())!; return Math.round(box.y + box.height / 2); }).toBeLessThanOrEqual(451);
  await sent.getByRole("button", { name: "Done" }).click();
  // Everywhere it shows: Sam's row (the notice above the tabs leaves it to the row here), the notice on the other
  // tabs, Settings' row, the rail's tooltip.
  const waiting = notice(page, "Waiting for Sam to accept mochi by");
  await expect(waiting).toHaveCount(0);
  const editors = page.getByRole("tabpanel").getByRole("list", { name: "Editors — 1" });
  await expect(editors).toContainText("Waiting to accept");
  await expect(editors).toContainText("transfer ends");
  await expect(editors.getByRole("button", { name: "Remove Sam" })).toHaveCount(0);
  await expect(editors.getByRole("button", { name: "Copy the link for Sam" })).toBeVisible();
  await expect(page.getByRole("tabpanel").getByRole("button", { name: "Transfer ownership" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^mochi, .*Waiting for Sam to become its owner/ })).toBeVisible();
  await page.getByRole("tab", { name: "Settings" }).click();
  await expect(waiting).toBeVisible();
  await expect(waiting.getByRole("button", { name: "Cancel the transfer to Sam" })).toBeVisible();
  await expect(page.locator("#transfer")).toContainText(/Waiting for Sam to accept\. The transfer ends \w/);
  await page.locator("#transfer").getByRole("button", { name: "Cancel the transfer to Sam" }).click();
  await expect(page.getByText("Transfer to Sam canceled. Their link no longer works. You can send a new one now.")).toBeVisible();
  // Gone at once everywhere (no second Cancel to press), and the focus on the row's title, where its buttons were.
  await expect(waiting).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Cancel the transfer to Sam" })).toHaveCount(0);
  await expect(page.locator("#transfer [data-row-title]")).toBeFocused();
  await expect(page.locator("#transfer").getByRole("button", { name: "Transfer", exact: true })).toBeVisible();
});

test("owner with several editors: anyone can be picked, with what they'd need to do first in grey; Back keeps the pick", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockEditors=3&mockEditorProblems=mia_draws:name_taken,sam_rolls:voice_live&tab=settings");
  const row = page.locator("#transfer");
  await expect(row).toContainText("Make one of mochi's editors its owner, like your new Discord account. You stay an editor.");
  await row.getByRole("button", { name: "Transfer", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(dialog).toContainText("Not listed?");
  await expect(dialog.getByRole("button", { name: "Add them as an editor first." })).toBeVisible();
  const next = dialog.getByRole("button", { name: "Next" });
  await expect(next).toBeDisabled();
  await expect(dialog.getByRole("radio")).toHaveCount(3);
  // Never off: Mia's name clash is hers (or a rename's) to fix before she accepts.
  await expect(dialog.getByRole("radio", { name: /Mia/ })).toBeEnabled();
  await expect(dialog).toContainText("Already has a bot named mochi.");
  await dialog.getByRole("radio", { name: /Mia/ }).check();
  await next.click();
  // The new step's title has the focus, so it's read first; the clash is a grey note, with the owner's own way out.
  await expect(dialog.getByRole("heading", { name: "Transfer ownership" })).toBeFocused();
  await expect(dialog).toContainText("Mia will need to rename their bot named mochi before they can accept, or you can rename mochi (its /mochi command changes too).");
  await expect(dialog.getByRole("button", { name: "Rename mochi" })).toBeVisible();
  await expect(dialog).toContainText("You, Sam, and Maximiliana Fernandes de Albuquerque stay editors and can still build and publish it.");
  await dialog.getByRole("button", { name: "Back" }).click();
  await expect(dialog.getByRole("radio", { name: /Mia/ })).toBeChecked();
  await dialog.getByRole("radio", { name: /Sam/ }).check();
  await next.click();
  // A call only makes them wait.
  await expect(dialog).toContainText("mochi is in a voice call. Sam can accept once it ends.");
  await page.keyboard.press("Escape");
  await expect(page.locator("#transfer").getByRole("button", { name: "Transfer", exact: true })).toBeFocused();
});

test("owner: a name clash doesn't stop sending, and shows while it waits; a refusal, and Discord not answering, do stop it", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockEditorProblems=sam_rolls:name_taken");
  await fromEditors(page);
  const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(dialog).toContainText("Sam will need to rename their bot named mochi before they can accept");
  await dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).fill("sam_rolls");
  await dialog.getByRole("button", { name: "Send transfer" }).click();
  await page.getByRole("dialog", { name: "Transfer sent" }).getByRole("button", { name: "Done" }).click();
  // While it waits: in the warning colours, with the owner's own way out.
  await page.getByRole("tab", { name: "Settings" }).click();
  const waiting = notice(page, "Waiting for Sam to accept mochi by");
  await expect(waiting).toContainText("Sam will need to rename their bot named mochi before they can accept");
  await waiting.getByRole("button", { name: "Rename mochi" }).click();
  await expect(page.getByRole("textbox", { name: "Name" })).toBeVisible();

  await open(page, "&mockShared=bot_mochi&mockTransferRefuse=rate_limited");
  await fromEditors(page);
  const refused = page.getByRole("dialog");
  await refused.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).fill("sam_rolls");
  await refused.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).press("Enter");
  // Why, as its title, and what to do; one blurple OK.
  await expect(page.getByRole("dialog", { name: "Too many transfers today" })).toContainText("You can send 5 transfers of mochi a day. Try again tomorrow.");
  await refused.getByRole("button", { name: "OK" }).click();
  await expect(refused).toHaveCount(0);

  await open(page, "&mockShared=bot_mochi&mockTransferRefuse=discord_unavailable");
  await fromEditors(page);
  const calm = page.getByRole("dialog", { name: "Transfer ownership" });
  const field = calm.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" });
  await field.fill("sam_rolls");
  await calm.getByRole("button", { name: "Send transfer" }).click();
  // Above the buttons, the field left as it was: Send transfer sends it again.
  await expect(calm.getByRole("alert")).toHaveText("Discord didn't answer, so nothing was sent. Try again in a minute.");
  await expect(field).not.toHaveAttribute("aria-invalid");
  await expect(calm.getByRole("button", { name: "Send transfer" })).toBeEnabled();
});

test("owner: in the 7 days after it changed owner, Settings says until when, with no Transfer", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockTransferSoon&tab=settings");
  const row = page.locator("#transfer");
  await expect(row).toContainText(/mochi changed owner recently\. You can transfer it again on \w/);
  await expect(row.getByRole("button")).toHaveCount(0);
});

test("the editor it's for (Sam, from Rowan): a red badge, a notice, the review, and Accept makes it theirs", async ({ page }) => {
  // Paid credits on: its AI's use is set beside their daily free AI. A bot they only edit isn't on their credits yet.
  await open(page, "&mockTransfer=incoming&mockSecrets&mockCredits=200");
  await expect(page.locator("[data-slot=mention-badge]")).toHaveText("1");
  await expect(page.getByText("On your credits")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^mochi, .*Rowan wants to make you its owner/ })).toBeVisible();
  // An editor's view: no Share tab yet.
  await expect(page.getByRole("tab", { name: "Share" })).toHaveCount(0);
  const offered = notice(page, "Rowan wants to make you the owner of mochi.");
  await offered.getByRole("button", { name: "Review the transfer of mochi" }).click();
  const review = page.getByRole("dialog", { name: /Rowan wants to make you the owner of\s*mochi/ });
  await expect(review).toBeFocused();
  // Always a date: "7 days" only ever means the wait after an owner change. Before 6 in the morning on this computer's
  // clock the time comes too ("Dec 7, 5:55 AM", endsOn in lib/transfer.ts), so the test passes at any hour it runs.
  await expect(review).toContainText(/You can decide later\. This transfer ends [A-Z][a-z]{2}\W\d{1,2}(,\W\d{1,2}:\d{2}\W[AP]M)?\./);
  const lines = review.getByRole("list", { name: "If you accept" });
  await expect(lines.getByRole("listitem").nth(1)).toHaveText("Rowan can't undo this. 7 days after you accept, you can transfer it to someone else, or back to Rowan.");
  await expect(lines).toContainText("Rowan and Leo stay editors, so they can still change and publish mochi. You can remove them.");
  await expect(lines).toContainText("You pay for its AI from now on. It uses your free AI first (45 credits a day across your bots), then your credits. In the last 7 days it used about 120 credits (about 17 a day).");
  await expect(lines).toContainText("Its 2 secrets (like API keys) belong to Rowan.");
  await review.getByRole("button", { name: "Accept" }).click();
  // No toast: the page, theirs now, says it once, with the old owner's keys to replace; the focus on the open tab.
  const theirs = notice(page, "You're the owner of mochi now. It still uses Rowan's 2 secrets. Replace them with your own.");
  await expect(theirs.getByRole("button", { name: "Open Secrets" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Activity" })).toBeFocused();
  await expect(page.getByRole("tab", { name: "Share" })).toBeVisible();
  await expect(page.locator("[data-slot=mention-badge]")).toHaveCount(0);
  await expect(offered).toHaveCount(0);
  await theirs.getByRole("button", { name: "OK, hide this note about mochi" }).click();
  await expect(theirs).toHaveCount(0);
  await page.getByRole("tab", { name: /^Editors/ }).click();
  await expect(page.getByRole("tabpanel").getByRole("list", { name: "Owner" })).toContainText("Sam (you)");
  await expect(page.getByRole("tabpanel").getByRole("list", { name: /^Editors/ })).toContainText("Rowan");
  // Who's working on what still says who did what.
  await page.getByRole("tab", { name: "Activity" }).click();
  await expect(page.getByText(/^Rowan · Working on it/)).toBeVisible();
});

test("the editor it's for: their own row has Review; Decline keeps it Rowan's; problems keep Accept off; an ended one says so", async ({ page }) => {
  await open(page, "&mockTransfer=incoming&tab=editors");
  const mine = page.getByRole("tabpanel").getByRole("listitem").filter({ hasText: "Sam (you)" });
  // Theirs to answer, not a wait.
  await expect(mine).toContainText("Offered to you");
  await mine.getByRole("button", { name: "Review" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Decline" }).click();
  await expect(page.getByText("You declined. mochi stays with Rowan.")).toBeVisible();
  // Its Review went with it: the focus on the open tab.
  await expect(page.getByRole("tab", { name: /^Editors/ })).toBeFocused();
  await expect(page.getByRole("button", { name: "Review" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "Share" })).toHaveCount(0);

  await open(page, "&mockTransfer=incoming-blocked&mockTransferProblems=name_taken,voice_live");
  await page.getByRole("button", { name: "Review" }).click();
  const blocked = page.getByRole("dialog");
  const before = blocked.getByRole("region", { name: "Before you can accept" });
  await expect(before).toContainText("You already have a bot named mochi");
  await expect(before).toContainText("mochi is in a voice call");
  await expect(before.getByRole("button", { name: "Rename your mochi" })).toBeVisible();
  await expect(before.getByRole("button", { name: "Check again" })).toBeVisible();
  await expect(blocked.getByRole("button", { name: "Accept" })).toBeDisabled();

  await open(page, "&mockTransfer=incoming&mockTransferAccept=ended");
  await page.getByRole("button", { name: "Review" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Accept" }).click();
  const ended = page.getByRole("dialog", { name: "This transfer isn't open anymore" });
  await expect(ended).toContainText("Rowan canceled this transfer. Rowan still owns mochi.");
  // Its title has the focus, and why is its description, so both are read at once.
  const endedTitle = ended.getByRole("heading", { name: "This transfer isn't open anymore" });
  await expect(endedTitle).toBeFocused();
  await expect(endedTitle).toHaveAccessibleDescription("Rowan canceled this transfer. Rowan still owns mochi.");
  await ended.getByRole("button", { name: "OK" }).click();
});

test("an accept refused for a limit says so at once, with its counts; Accept goes off", async ({ page }) => {
  await open(page, "&mockTransfer=incoming&mockTransferAccept=over_feeds");
  await page.getByRole("button", { name: "Review the transfer of mochi" }).click();
  const review = page.getByRole("dialog");
  await review.getByRole("button", { name: "Accept" }).click();
  const before = review.getByRole("region", { name: "Before you can accept" });
  await expect(before).toContainText("mochi watches 12 feeds (sites it checks for new posts). Your bots already watch 100, and one account can have 100 in all. Remove 12 from your bots, then check again.");
  await expect(before.getByRole("heading", { name: "Before you can accept" })).toBeFocused();
  await expect(review.getByRole("button", { name: "Accept" })).toBeDisabled();
  // The read that follows doesn't list it (only the accept checks it): it stays until Check again.
  await page.waitForTimeout(600);
  await expect(before).toContainText("mochi watches 12 feeds");
  await before.getByRole("button", { name: "Check again" }).click();
  await expect(review.getByRole("region", { name: "Before you can accept" })).toHaveCount(0);
  await expect(review.getByRole("button", { name: "Accept" })).toBeEnabled();
});

test("a transfer ending in the early hours says the time too, the same in every place", async ({ page }) => {
  // Sent at 00:30 (this computer's clock): it ends at 00:30 seven days on, so "by Dec 5" alone would promise a day.
  await page.clock.install({ time: new Date(2026, 10, 28, 0, 30) });
  await open(page, "&mockShared=bot_mochi&open=transfer");
  const dialog = page.getByRole("dialog");
  const early = /Dec\W5,\W12:30\WAM/;
  await expect(dialog).toContainText(/They have until Dec\W5,\W12:30\WAM to accept\./);
  await dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).fill("sam_rolls");
  await dialog.getByRole("button", { name: "Send transfer" }).click();
  await expect(page.getByRole("dialog", { name: "Transfer sent" })).toContainText(early);
  await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("tabpanel").getByRole("list", { name: "Editors — 1" })).toContainText(early);
});

test("the owner's own keys only are called theirs (after A→B→A, a key Sam added stays)", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockSecrets&mockSecretsFrom=sam&open=transfer");
  const line = page.getByRole("dialog").getByRole("list", { name: "What changes" }).getByRole("listitem").filter({ hasText: "(like an API key)" });
  await expect(line).toContainText("Its secret (like an API key) is yours.");
  await expect(line).toContainText("1 more secret, added by someone else, also stays.");
});

test("Secrets you added never shows the list from when they owned it", async ({ page }) => {
  await page.clock.install();
  await open(page, "&mockTransfer=outgoing&mockSecrets&mockSecretsFrom=sam&mockTransferAcceptedIn=1000&tab=settings");
  await expect(page.locator("#secrets")).toContainText("WEATHER_KEY");
  await lookAgain(page);
  // An editor now: only the key they set.
  const mine = page.locator("#your-secrets");
  await expect(mine).toContainText("STRIPE_KEY");
  await expect(mine).not.toContainText("WEATHER_KEY");
});

test("other people's caps say so, by scope", async ({ page }) => {
  await open(page, "&mockTransfer=incoming-blocked&mockTransferProblems=over_feeds&mockTransferScope=others");
  await page.getByRole("button", { name: "Review the transfer of mochi" }).click();
  await expect(page.getByRole("dialog").getByRole("region", { name: "Before you can accept" })).toContainText("mochi watches 12 feeds for other people's servers and DMs. Your bots already watch 47 there, and one account can have 50 in all for other people. Remove 9 from your bots, then check again.");
});

test("Sam accepting elsewhere closes the old owner's dialog: never a review for them", async ({ page }) => {
  await page.clock.install();
  // The sent step, from its link (the owner's dialog opens on it while one waits).
  await open(page, "&mockTransfer=outgoing&mockTransferAcceptedIn=1000&open=transfer");
  await expect(page.getByRole("dialog", { name: "Transfer sent" })).toBeVisible();
  await lookAgain(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(notice(page, "Sam accepted. mochi is Sam's now, and you're an editor.")).toBeVisible();
});

test("the chosen editor leaving while the owner confirms: why, never an empty dialog", async ({ page }) => {
  await page.clock.install();
  await open(page, "&mockShared=bot_mochi&mockEditorLeavesIn=1000&open=transfer");
  await expect(page.getByRole("dialog", { name: "Transfer ownership" })).toContainText("mochi stays yours until Sam accepts.");
  await lookAgain(page);
  const gone = page.getByRole("dialog", { name: "Sam isn't an editor anymore" });
  await expect(gone).toContainText("Only an editor of mochi can become its owner.");
  await gone.getByRole("button", { name: "OK" }).click();
});

test("transfers off (503): sending, canceling and accepting each say so calmly", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockTransferDown&open=transfer");
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).fill("sam_rolls");
  await dialog.getByRole("button", { name: "Send transfer" }).click();
  await expect(page.getByRole("dialog", { name: "Transfers aren't available right now" })).toContainText("Nothing was sent. Try again later.");

  await open(page, "&mockTransfer=outgoing&mockTransferDown&tab=settings");
  await page.locator("#transfer").getByRole("button", { name: "Cancel the transfer to Sam" }).click();
  await expect(page.getByText("Transfers aren't available right now. Try again later.")).toBeVisible();
  // Still waiting: its Cancel is still there.
  await expect(page.locator("#transfer").getByRole("button", { name: "Cancel the transfer to Sam" })).toBeVisible();

  await open(page, "&mockTransfer=incoming&mockTransferDown");
  await page.getByRole("button", { name: "Review the transfer of mochi" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Accept" }).click();
  await expect(page.getByText("Transfers aren't available right now. Try again later.")).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Accept" })).toBeEnabled();
});

test("after accepting, its link shows the page it is now (no 'changed owner recently')", async ({ page }) => {
  await open(page, "&mockLastTransfer=incoming-accepted&open=transfer");
  await expect(page.getByRole("tab", { name: "Share" })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("an editor's secrets go with them: Remove and Leave say so first", async ({ page }) => {
  // Sam owns mochi now; Rowan, an editor, set its 2 secrets.
  await open(page, "&mockLastTransfer=incoming-accepted&mockSecrets&tab=editors");
  await page.getByRole("tabpanel").getByRole("button", { name: "Remove Rowan" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Their 2 secrets go with them, so mochi stops using those keys. Add your own first if mochi needs them.");
  await page.keyboard.press("Escape");
  await page.getByRole("tabpanel").getByRole("button", { name: "Remove all editors" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Their 2 secrets go with them");
  await page.keyboard.press("Escape");
  // Rowan, the editor, leaving.
  await open(page, "&mockLastTransfer=accepted&mockSecrets&tab=editors");
  await page.getByRole("tabpanel").getByRole("button", { name: "Leave mochi" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("You lose access now. Sam can add you again later. Your 2 secrets on mochi are removed too.");
});

test("an editor's Settings lists the secrets they added, theirs to remove", async ({ page }) => {
  // Rowan gave mochi (and its 2 keys) to Sam: Rowan, an editor now, still sees and removes only their own.
  await open(page, "&mockLastTransfer=accepted&mockSecrets&tab=settings");
  const row = page.locator("#your-secrets");
  await expect(row).toContainText("mochi keeps using these keys until you or its owner remove them. Nobody can see their values.");
  const keys = row.getByRole("listitem");
  const count = await keys.count();
  expect(count).toBeGreaterThan(0);
  await expect(row.getByRole("button", { name: /^Edit/ })).toHaveCount(0);
  await keys.first().getByRole("button", { name: /^Remove / }).click();
  await expect(keys).toHaveCount(count - 1);
});

test("how it ended: its owner is told once (OK puts it away), and the editor's link says why it closed", async ({ page }) => {
  await open(page, "&mockLastTransfer=declined");
  const told = notice(page, "Sam declined. mochi stays yours.");
  await told.getByRole("button", { name: "OK, hide this note about mochi" }).click();
  await expect(told).toHaveCount(0);
  // The notice went with its OK: the focus on the open tab.
  await expect(page.getByRole("tab", { name: "Activity" })).toBeFocused();
  await open(page, "&mockLastTransfer=declined");
  await expect(page.getByRole("tab", { name: "Settings" })).toBeVisible();
  await expect(told).toHaveCount(0);

  await open(page, "&mockLastTransfer=accepted");
  await expect(notice(page, "Sam accepted. mochi is Sam's now, and you're an editor.")).toBeVisible();
  await open(page, "&mockLastTransfer=expired");
  await expect(notice(page, /Your transfer to Sam ended on \w+.* mochi stays yours\./)).toBeVisible();
  // A cancel they did themselves: nothing to tell.
  await open(page, "&mockLastTransfer=cancelled");
  await expect(page.getByRole("tab", { name: "Settings" })).toBeVisible();
  await expect(notice(page, "Sam")).toHaveCount(0);

  await open(page, "&mockLastTransfer=incoming-expired&open=transfer");
  await expect(page.getByRole("dialog", { name: "This transfer isn't open anymore" }).getByText(/^This transfer ran out on .+\. Rowan still owns mochi\.$/)).toBeVisible();
});

test("?open=transfer opens the owner's dialog, or the review for the editor it's for", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&open=transfer");
  await expect(page.getByRole("dialog", { name: "Transfer ownership" })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Editors/, includeHidden: true })).toHaveAttribute("aria-selected", "true");
  await open(page, "&mockTransfer=incoming&open=transfer");
  await expect(page.getByRole("dialog", { name: /Rowan wants to make you the owner of/ })).toBeVisible();
  // With no editors, the owner's dialog says how to get one.
  await open(page, "&open=transfer");
  const none = page.getByRole("dialog", { name: "Transfer ownership" });
  await expect(none).toContainText("You can only give mochi to one of its editors.");
  await expect(none).toContainText("Moving to a new Discord account?");
  await expect(none.getByRole("button", { name: "Add an editor" })).toBeVisible();
});

test("who changed what says each step of a transfer, from the giver's side", async ({ page }) => {
  await open(page, "&mockShared=bot_mochi&mockHistory=transfers&tab=editors");
  await page.getByRole("tabpanel").getByRole("button", { name: "Who changed what" }).click();
  const history = page.getByRole("dialog", { name: "Who changed what" });
  await expect(history).toContainText("Sam declined the transfer from Rowan");
  await expect(history).toContainText("Rowan sent a transfer to Sam");
  await expect(history).toContainText("Rowan canceled the transfer to Sam");
  await expect(history).toContainText("Rowan became the owner (from Sam)");
});
