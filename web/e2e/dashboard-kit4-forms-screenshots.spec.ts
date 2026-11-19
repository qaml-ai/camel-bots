import { deflateSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Kit 4's form parts on the mock's kit 4 pages (`?mockPages=kit4-forms`, api/mock/pages-kit4-forms.ts): a live preview
 * beside its form, a colour, an emoji picker, Settings in a half column (Welcome); FieldLists stacked and side by
 * side, added to, moved by the keyboard and dragged, full, with the form's and the server's words on a cell (Support);
 * fields that show and hide, words as chips, a Button window of eight fields that scrolls inside, times in a named zone
 * (AutoMod). Kit 4 probe re-run: a form that edits what is saved has unsaved changes (the bar, presses held back,
 * in a panel's window its footer and its close too), a list with `min` starts with an empty row, a number box is
 * compact. Dark (the app is always dark) at 1920, 1440, 1100 and 390 in English, at 1440 and 390 in French and
 * Japanese, and in the builder chat's dashboard window at 1440 and 390. Into SHOTS_DIR as k4f-<shot>-<lang>-<width>.png.
 * Run with `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-kit4-forms-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const dashboard = (page: string, lang: string) => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit4-forms&page=${page}&lang=${lang}`;

/**
 * A server emoji's picture: the image proxy has no server in the mock, so each emoji id gets a drawn stand-in (a
 * coloured tile with a smile). A PNG, as the proxy sends: the picture queue (avatar-queue.ts) takes raster pictures only.
 */
const EMOJI_ART = new Map<string, Buffer>();
function emojiArt(id: string): Buffer {
  const made = EMOJI_ART.get(id);
  if (made) return made;
  const hue = (Number(id.slice(-2)) * 47) % 360, size = 64;
  const [r, g, b] = hslToRgb(hue, 0.7, 0.55);
  const smile: [number, number][] = [];
  for (let step = 0; step <= 40; step++) {
    const at = step / 40, from = 1 - at; // M20 40 c6 7 18 7 24 0
    smile.push([from ** 3 * 20 + 3 * from ** 2 * at * 26 + 3 * from * at ** 2 * 38 + at ** 3 * 44, from ** 3 * 40 + 3 * from ** 2 * at * 47 + 3 * from * at ** 2 * 47 + at ** 3 * 40]);
  }
  const inTile = (x: number, y: number) => {
    const dx = Math.max(20 - x, 0, x - 44), dy = Math.max(20 - y, 0, y - 44);
    return dx * dx + dy * dy <= 16 * 16;
  };
  const white = (x: number, y: number) => (x - 23) ** 2 + (y - 27) ** 2 <= 25 || (x - 41) ** 2 + (y - 27) ** 2 <= 25
    || smile.some(([sx, sy]) => (x - sx) ** 2 + (y - sy) ** 2 <= 2.5 ** 2);
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let tile = 0, light = 0;
      for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const) {
        const px = x + ox, py = y + oy;
        if (!inTile(px, py)) continue;
        tile++;
        if (white(px, py)) light++;
      }
      const at = y * (size * 4 + 1) + 1 + x * 4, mix = tile ? light / tile : 0;
      rows[at] = Math.round(r + (255 - r) * mix); rows[at + 1] = Math.round(g + (255 - g) * mix); rows[at + 2] = Math.round(b + (255 - b) * mix);
      rows[at + 3] = Math.round((tile / 4) * 255);
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
  EMOJI_ART.set(id, png);
  return png;
}
function hslToRgb(hue: number, sat: number, light: number): [number, number, number] {
  const k = (n: number) => (n + hue / 30) % 12, a = sat * Math.min(light, 1 - light);
  const f = (n: number) => Math.round(255 * (light - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return [f(0), f(8), f(4)];
}
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4), crc = Buffer.alloc(4), named = Buffer.concat([Buffer.from(type, "ascii"), data]);
  length.writeUInt32BE(data.length);
  let c = 0xffffffff;
  for (const byte of named) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
  crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, named, crc]);
}
test.beforeEach(async ({ page }) => {
  await page.route("**/api/pages/img?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("u") ?? "";
    const emoji = /^https:\/\/cdn\.discordapp\.com\/emojis\/(\d+)\./.exec(target);
    if (emoji) return route.fulfill({ status: 200, contentType: "image/png", body: emojiArt(emoji[1]!) });
    if (!target.startsWith("https://cdn.discordapp.com/")) return route.fulfill({ status: 404 });
    try { await route.fulfill({ response: await route.fetch({ url: target }) }); } catch { await route.fulfill({ status: 502 }); }
  });
});

function shooter(page: Page, lang: string, width: number) {
  return async (name: string) => {
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${DIR}/k4f-${name}-${lang}-${width}.png`, fullPage: false, animations: "disabled" });
  };
}
/** Its opening zoom done, so it is where it stays. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);
/** A heading at the top of the page's scroll. */
const toTop = (at: Locator) => at.evaluate(el => el.scrollIntoView({ block: "start" }));
/** No toast left from before, so each picture shows its own. The pointer leaves first: a toast under it waits. */
const toastsGone = async (page: Page) => {
  await page.mouse.move(1, 1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
};
/** A box of chips opens from its arrow: a press in its middle may land on a chip's cross, which takes it off. */
const openChips = async (field: Locator) => {
  const box = await field.boundingBox();
  await field.click({ position: { x: box!.width - 20, y: box!.height / 2 } });
};
/** A paste, as a person's: text with commas and new lines. */
const paste = (into: Locator, text: string) => into.evaluate((el, words) => {
  const data = new DataTransfer();
  data.setData("text", words);
  el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, text);

async function open(page: Page, id: string, lang: string, width: number) {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 960 });
  await page.goto(dashboard(id, lang));
  await expect(page.locator(".dash-form").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

const SEARCH = { en: "Find an emoji", fr: "Trouver un emoji", ja: "絵文字を検索" } as const;
const SAVE_DONE = "Saved. New members get this message.";

for (const lang of ["en", "fr", "ja"] as const) {
  const widths = lang === "en" ? [1920, 1440, 1100, 390] : [1440, 390];
  for (const width of widths) {
    test(`kit 4 welcome: live preview, colour, emoji, Settings by their width, ${lang} ${width}`, async ({ page }) => {
      test.setTimeout(240_000);
      const shot = shooter(page, lang, width);
      await open(page, "k4-welcome", lang, width);
      const preview = page.locator(".dash-form-preview");
      await expect(preview.getByRole("article")).toBeVisible();
      // As it opens: nothing changed, so no words over the preview.
      await expect(preview.locator(".dash-form-preview-note")).toHaveCount(0);
      await shot("01-welcome");

      // Typed: the preview follows half a second after the last key, the last answer on screen meanwhile.
      const message = page.getByLabel("Message", { exact: true });
      await message.fill("Hey {user}, welcome to **{server}**! Read #rules first.");
      await page.getByRole("radio", { name: "#e91e63" }).click();
      await expect(preview).toContainText("Read #rules first.", { timeout: 5000 });
      await expect(preview.locator(".dash-form-preview-note")).not.toHaveClass(/is-busy/);
      // The form edits the saved welcome: changed, it says so over the preview and in the unsaved changes bar.
      await expect(preview.locator(".dash-form-preview-note")).toHaveText(lang === "en" ? "Not saved yet" : /.+/);
      const bar = page.locator(".dash-save-box");
      await expect(bar).toBeVisible();
      // Narrow, the preview is under the fields: in view with the colour just picked.
      await preview.scrollIntoViewIfNeeded();
      await shot("02-typed");
      // Another page while it is unsaved: held back, the bar red (Discord's settings, and the page's own Settings).
      if (width >= 1100) {
        await page.getByRole("navigation").getByRole("button", { name: /^Support/ }).first().click();
        await expect(bar).toHaveAttribute("data-asked", "");
        await expect(page.getByRole("heading", { name: "Welcome", exact: true })).toBeVisible();
        await shot("02-held");
        await expect(bar).not.toHaveAttribute("data-asked", { timeout: 5000 });
      }

      // The custom colour's box: Discord's square and strip of hues, the keyboard on the square as it opens.
      await page.getByRole("button", { name: /^(Custom colour|Couleur personnalisée|カスタムカラー)$/ }).click();
      const square = page.locator(".dash-hue-square");
      await expect(square).toBeFocused();
      await still(page.locator(".dash-hex"));
      await shot("03-colour-picker");
      // The strip by the keyboard, ten degrees at a time; the square, brighter and less grey.
      await page.keyboard.press("Tab");
      await expect(page.locator(".dash-hue-strip")).toBeFocused();
      for (let at = 0; at < 6; at++) await page.keyboard.press("Shift+ArrowRight");
      await square.focus();
      await page.keyboard.press("Shift+ArrowUp");
      await expect(page.locator(".dash-swatch.is-custom.is-on")).toBeVisible();
      // A code half typed is no colour yet, and red only once Enter asks for it.
      const hex = page.locator(".dash-hex-input");
      await hex.fill("#f0b2");
      await expect(hex).not.toHaveClass(/is-bad/);
      await hex.press("Enter");
      await expect(hex).toHaveClass(/is-bad/);
      await shot("03-colour-typing");
      await hex.fill("#f0b232");
      await hex.press("Enter");
      await expect(page.locator(".dash-hex")).toBeHidden();
      await expect(page.locator(".dash-swatch.is-custom.is-on")).toBeVisible();
      await expect(preview.locator(".dash-form-preview-note")).not.toHaveClass(/is-busy/, { timeout: 5000 });
      await shot("04-colour-custom");

      // The emoji picker: the server's own first, then the unicode ones by category; a search.
      await page.locator(".dash-emoji-pick").click();
      const menu = page.locator(".dash-emoji-menu");
      await expect(menu.locator(".dash-emoji-cell").nth(20)).toBeVisible();
      await still(menu);
      await menu.locator(".dash-emoji-cell").nth(2).hover();
      await shot("05-emoji");
      await menu.getByRole("button", { name: lang === "en" ? "Food" : lang === "fr" ? "Nourriture" : "食べ物" }).click();
      await page.waitForTimeout(200);
      await shot("06-emoji-food");
      await page.getByRole("combobox", { name: SEARCH[lang] }).fill("party");
      await expect(menu.getByRole("option", { name: "party popper" })).toBeVisible();
      await shot("07-emoji-search");
      await menu.getByRole("option", { name: "party popper" }).click();
      await expect(menu).toBeHidden();
      await expect(page.locator(".dash-emoji-pick")).toContainText("🎉");
      await expect(preview).toContainText("🎉", { timeout: 5000 });
      await preview.scrollIntoViewIfNeeded();
      await shot("08-emoji-picked");

      // A preview whose data fails says so in its frame; the form goes on working.
      await message.fill("This will fail");
      await expect(preview.locator(".dash-form-preview-error")).toBeVisible({ timeout: 5000 });
      await preview.scrollIntoViewIfNeeded();
      await shot("09-preview-error");
      // The bot's own no, in the unsaved changes bar (the form's own button may be out of sight).
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.locator(".dash-save-alert")).toContainText("mochi can't save a message that says fail.");
      await expect(page.locator(".dash-form-problem")).toHaveCount(0);
      await shot("10-refused");
      await message.fill("Welcome {user}! Say hi in #general.");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: SAVE_DONE })).toBeVisible();
      // Saved: the preview asks again at once, with what the form shows now; no error from before stays.
      await expect(preview.getByRole("article")).toBeVisible();
      await expect(preview.locator(".dash-form-preview-error")).toHaveCount(0);
      await expect(preview.locator(".dash-form-preview-note")).toHaveCount(0);
      // Saved: nothing unsaved, no bar; the form shows the saved welcome.
      await expect(page.locator(".dash-save-box")).toHaveCount(0);
      await expect(message).toHaveValue("Welcome {user}! Say hi in #general.");
      await preview.scrollIntoViewIfNeeded();
      await shot("11-saved");
      await toastsGone(page);

      // Settings in a half column: their rows by the card's own width.
      await toTop(page.locator(".dash-setting-card").first());
      await page.waitForTimeout(150);
      await shot("12-settings");
    });

    test(`kit 4 support: FieldLists, ${lang} ${width}`, async ({ page }) => {
      test.setTimeout(240_000);
      const shot = shooter(page, lang, width);
      await open(page, "k4-tickets", lang, width);
      // Two saved questions, two reaction roles, and one empty reply (the replies need one: `min`).
      await expect(page.locator(".dash-flist-row")).toHaveCount(5);
      await shot("20-tickets");

      // Added: the new row at the end, the focus in its first field.
      const add = page.getByRole("button", { name: "Add a question" });
      await add.click();
      const rows = page.locator(".dash-field-list").first().locator(".dash-flist-row");
      await expect(rows).toHaveCount(3);
      await expect(rows.nth(2).locator("input").first()).toBeFocused();
      await page.keyboard.type("Which server are you in?");
      await shot("21-added");

      // Moved by the keyboard: Alt and the up arrow on the grip; a screen reader hears where it went.
      await rows.nth(2).locator(".dash-flist-grip").focus();
      await page.keyboard.press("Alt+ArrowUp");
      await expect(rows.nth(1).locator("input").first()).toHaveValue("Which server are you in?");
      await expect(rows.nth(1).locator(".dash-flist-grip")).toBeFocused();
      await shot("22-moved-keys");

      // Dragged by the grip with the pointer: the row lifts, a blurple line shows where it lands (after the next row).
      await rows.nth(0).evaluate(el => el.scrollIntoView({ block: "start" }));
      const grip = await rows.nth(0).locator(".dash-flist-grip").boundingBox();
      const next = await rows.nth(1).boundingBox();
      await page.mouse.move(grip!.x + grip!.width / 2, grip!.y + grip!.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip!.x + grip!.width / 2, next!.y + next!.height * 0.9, { steps: 8 });
      // Its copy follows the pointer, the row stays faded in its place, the line runs under the copy (row-drag.ts).
      await expect(page.locator(".dash-flist-rows > .dash-drag-copy")).toBeVisible();
      await expect(page.locator(".dash-flist-row[data-drag-ghost]")).toHaveCount(1);
      await expect(page.locator(".dash-flist-rows > .dash-drop-line")).toBeVisible();
      await shot("23-dragging");
      await page.mouse.up();
      await expect(rows.nth(1).locator("input").first()).toHaveValue("What do you need help with?");
      await shot("24-dropped");

      // Full at five: Add stays, faded, and says why.
      await add.click();
      await add.click();
      await expect(rows).toHaveCount(5);
      await expect(add).toHaveAttribute("aria-disabled", "true");
      await shot("25-full");

      // Saved with two questions left empty: each says so under it, and the first takes the focus.
      await page.getByRole("button", { name: "Save questions" }).click();
      await expect(page.locator(".dash-field-list .dash-error").first()).toBeVisible();
      await shot("26-required");
      await rows.nth(3).locator("input").first().fill("Your age");
      await rows.nth(4).locator("input").first().fill("Anything else?");
      // The server's words about one cell, under that cell (`questions.1.label`).
      await rows.nth(1).locator("input").first().fill("See https://help.example");
      await page.getByRole("button", { name: "Save questions" }).click();
      await expect(page.getByText("A question can't hold a link.")).toBeVisible();
      await rows.nth(1).scrollIntoViewIfNeeded();
      await shot("27-server-cell");
      await rows.nth(1).locator("input").first().fill("Which server are you in?");
      await page.getByRole("button", { name: "Save questions" }).click();
      await expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: "Saved. 5 questions." })).toBeVisible();
      // The list starts from the saved questions (a data default): after the save it shows all five, as saved.
      await expect(rows).toHaveCount(5);
      await expect(rows.nth(3).locator("input").first()).toHaveValue("Your age");
      await shot("28-saved");
      await toastsGone(page);

      // Reaction roles side by side when the half column has room; replies start with one empty box (`min`).
      await toTop(page.getByRole("heading", { name: "Reaction roles" }));
      await page.waitForTimeout(150);
      const replies = page.locator(".dash-field-list").filter({ hasText: "Replies" }).locator(".dash-flist-row");
      await expect(replies).toHaveCount(1);
      await shot("29-roles-replies");
      await replies.first().locator("textarea").fill("Thanks! A mod will be with you soon.");
      await shot("30-reply-added");

      // A panel's window: a form that edits the panel, and "Update" and "Delete panel" in its footer.
      await toTop(page.getByRole("heading", { name: "Panels" }));
      await page.getByRole("button", { name: /Roles panel/ }).click();
      const panelWindow = page.getByRole("dialog");
      await expect(panelWindow.getByLabel("Name", { exact: true })).toHaveValue("Roles panel");
      await still(panelWindow);
      await shot("31-panel-window");
      // Changed: the bar floats at the bottom of the window's body, over its footer.
      await panelWindow.getByLabel("Title", { exact: true }).fill("Pick your roles below");
      const windowBar = panelWindow.locator(".dash-save-box");
      await expect(windowBar).toBeVisible();
      await shot("32-panel-unsaved");
      // "Update" would post what is saved and leave the edit behind: held back, the bar red. Escape too.
      await panelWindow.getByRole("button", { name: "Update", exact: true }).click();
      await expect(windowBar).toHaveAttribute("data-asked", "");
      await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
      await shot("33-panel-held");
      await page.keyboard.press("Escape");
      await expect(panelWindow).toBeVisible();
      // Saved from the window's footer (kit 5: the Form's Save is there, so the bar has no second one): everything
      // works again, and Update posts the new title.
      await expect(windowBar.locator(".dash-save-do")).toHaveCount(0);
      await panelWindow.locator(".dash-window-foot").getByRole("button", { name: "Save panel", exact: true }).click();
      await expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: "Saved. Press Update to show it in Discord." })).toBeVisible();
      await expect(windowBar).toHaveCount(0);
      await expect(panelWindow.getByLabel("Title", { exact: true })).toHaveValue("Pick your roles below");
      await shot("34-panel-saved");
      await toastsGone(page);
      await panelWindow.getByRole("button", { name: "Update", exact: true }).click();
      await expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: "Updated in #roles." })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(panelWindow).toBeHidden();
    });

    test(`kit 4 automod: fields that show and hide, chips, a big window, zones, ${lang} ${width}`, async ({ page }) => {
      test.setTimeout(240_000);
      const shot = shooter(page, lang, width);
      await open(page, "k4-automod", lang, width);
      await shot("40-automod");

      // Time out picked: its length shows, with the warning.
      await page.getByRole("combobox", { name: "When someone writes one" }).click();
      await page.getByRole("option", { name: "Time them out" }).click();
      await expect(page.getByText("Time out for", { exact: true })).toBeVisible();
      await shot("41-shown");

      // Chips: typed with Enter and a comma, pasted with new lines.
      const words = page.locator(".dash-chips-input").first();
      await words.click();
      await words.type("crypto airdrop");
      await words.press("Enter");
      await words.type("scam link,");
      await paste(words, "hack\nfree robux");
      await expect(page.locator(".dash-field").first().locator(".dash-chip")).toHaveCount(7);
      await words.type("still typing");
      await shot("42-chips");
      // Backspace in the empty box takes the last one off.
      await words.fill("");
      await words.press("Backspace");
      await expect(page.locator(".dash-field").first().locator(".dash-chip")).toHaveCount(6);

      // Links picked under "Also check": the allowed sites show.
      await openChips(page.getByRole("combobox", { name: "Also check" }));
      await page.getByRole("option", { name: "Links" }).click();
      await page.keyboard.press("Escape");
      await expect(page.getByText("Allowed sites", { exact: true })).toBeVisible();
      await page.getByText("Allowed sites", { exact: true }).scrollIntoViewIfNeeded();
      await shot("43-also-links");

      // The window of eight fields: it scrolls inside, its title and buttons stay.
      await page.getByRole("button", { name: "New announcement" }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await still(dialog);
      await shot("44-window");
      await dialog.locator(".dash-modal-scroll").evaluate(el => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(150);
      await shot("45-window-end");
      // Once: the day and time, in New York time; the days and the time of day go.
      await dialog.locator(".dash-modal-scroll").evaluate(el => { el.scrollTop = 0; });
      const cell = (words: string) => dialog.locator(".dash-cells:not(.is-measure) .dash-cell", { hasText: words });
      await cell("Once").click();
      await expect(dialog.getByText("When", { exact: true })).toBeVisible();
      await dialog.getByText("When", { exact: true }).scrollIntoViewIfNeeded();
      await shot("46-window-once");
      await cell("Every day").click();
      const at = dialog.getByRole("combobox", { name: "At" });
      await at.scrollIntoViewIfNeeded();
      await at.click();
      await expect(page.locator(".dash-time-menu")).toBeVisible();
      await shot("47-window-time");
      await page.keyboard.press("Escape");
      // Sent with the title empty: the field says so, the window stays, the action is "Schedule".
      await dialog.getByRole("button", { name: "Schedule" }).click();
      await expect(dialog.locator(".dash-error").first()).toBeVisible();
      await shot("48-window-problem");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();

      // Open hours: times and a day in Tokyo time, a hint under the first.
      await toTop(page.getByRole("heading", { name: "Open hours" }));
      await page.waitForTimeout(150);
      await shot("49-hours");
    });
  }
}

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page) => page.getByRole("region", { name: /^mochi's (test channel|dashboard)$/ });

for (const width of [1440, 390]) {
  test(`kit 4 forms in the builder chat's dashboard window ${width}`, async ({ page }) => {
    test.setTimeout(180_000);
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    const shot = shooter(page, "en", width);
    await page.goto("/?mock=seeded&fast&mockPages=kit4-forms");
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await box(page).fill("@mochi ");
    if (mobile) await page.getByRole("button", { name: "Try mochi in its test channel" }).click();
    const mochi = panel(page);
    await expect(mochi).toBeVisible();
    await mochi.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ }).click();
    const pages = mochi.getByRole("navigation", { name: "Pages" });
    await pages.getByRole("button", { name: /Welcome/ }).click();
    await expect(mochi.locator(".dash-form-preview article")).toBeVisible();
    await shot("60-chat-welcome");
    await mochi.locator(".dash-form-preview").scrollIntoViewIfNeeded();
    await shot("61-chat-preview");
    await mochi.locator(".dash-setting-card").first().evaluate(el => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await shot("62-chat-settings");
    // Unsaved in the chat's window: another page is held back, the bar red; after Reset it goes.
    await mochi.getByLabel("Message", { exact: true }).fill("Hello {user}!");
    await pages.getByRole("button", { name: /Support/ }).click();
    await expect(mochi.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
    await shot("67-chat-held");
    await mochi.locator(".dash-save-reset").click();
    await expect(mochi.locator(".dash-save-box")).toHaveCount(0);
    await pages.getByRole("button", { name: /Support/ }).click();
    await expect(mochi.locator(".dash-flist-row").first()).toBeVisible();
    await shot("63-chat-tickets");
    await mochi.getByRole("heading", { name: "Reaction roles" }).evaluate(el => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(150);
    await shot("64-chat-roles");
    await pages.getByRole("button", { name: /AutoMod/ }).click();
    await expect(mochi.locator(".dash-chips-input").first()).toBeVisible();
    await shot("65-chat-automod");
    await mochi.getByRole("button", { name: "New announcement" }).scrollIntoViewIfNeeded();
    await mochi.getByRole("button", { name: "New announcement" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await still(dialog);
    await shot("66-chat-window");
  });
}
