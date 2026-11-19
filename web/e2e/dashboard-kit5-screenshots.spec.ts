import { readFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Kit 5 on the mock's kit 5 pages (`?mockPages=kit5`, api/mock/pages-kit5.ts; the kit 5 spec, sections 1 to 3): a page
 * Form with "Send me a test" (it keeps what the form shows) beside its Save, the test's check on the button pressed; a
 * reaction-roles panel's window whose footer holds its Form's "Save and post" and "Save" on the right and "Delete panel"
 * on the left, the unsaved bar without a second Save; a ticket panel's window whose categories open a category's
 * window over it (the stack on a computer and a phone, the back arrow by the keyboard, Escape closing the top one only,
 * the focus back on the row, the panel's edits kept). Dark at 1920, 1440, 1100 and 390, in English, French and
 * Japanese. Into SHOTS_DIR as k5-<shot>-<lang>-<width>.png.
 *
 * Round 2 (the kit 5 spec's §4 and §5, the Modal, the picture field): a welcome card whose banner is a picture field
 * and whose live preview has a thumbnail and the banner together; a picture field empty, its server's pictures open,
 * a picture removed (asked first), uploading, filled, refused, and with uploads off; a server board (tiles with long
 * labels, a leaderboard with the viewer's row lit, times on the server's clock named after the column's label, a log
 * with a filter and a Switch column pinned at the right, number boxes sized by their `max`, a ticket's window of facts
 * and a short table); a test form's live Tag and Text after typing; a dice roller's rolls (a FieldList sized by its
 * fields' `max`); Discord forms on the page, live in a form, and in a window. SHOTS_TAG=before names a run's pictures
 * k5-before-…, for the §5 fixes' before and after.
 * Round 3 (critic 1, the lead, the code review): toasts clear of what was pressed and of a window's footer, a phone's
 * footer stacked, a window's head following its list, a live Discord layout whose words never split, a role cut in its
 * cell, a shop's cards with whole tags. A phone's pictures are a touch screen's (`hasTouch`): no hover.
 * Round 4 (the lead's): a Discord section's button goes under its words, the section's width, when the words would
 * have under 200px beside it.
 * Round 5 (critic 2, the kit 4 regressions, the probe): a phone footer's main button on its own line and the others
 * on one line under it, Delete last; toasts centred on the content column and clear of controls where they can be;
 * done buttons keep their words; the unsaved bar docked; a window's two-column table under its facts; the lit row's
 * "You"; each shot scrolled to its own subject (31, 32, 41, 42, 71 and 82 were the same pictures as 30, 40, 43 and
 * 81 at desktop widths).
 * Run with `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-kit5-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

type Lang = "en" | "fr" | "ja";
const CATALOGS = Object.fromEntries((["fr", "ja"] as const).map(lang => [lang, JSON.parse(readFileSync(new URL(`../src/i18n/${lang}.json`, import.meta.url), "utf8")) as Record<string, string>]));
/** The app's words in `lang` (its catalogs; the page's own words stay as the bot wrote them). */
const say = (lang: Lang, key: string, values: Record<string, string> = {}) =>
  Object.entries(values).reduce((done, [name, value]) => done.split(`{${name}}`).join(value), lang === "en" ? key : CATALOGS[lang]?.[key] ?? key);

const dashboard = (page: string, lang: Lang) => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=${page}&lang=${lang}`;
const TAG = process.env.SHOTS_TAG ? `${process.env.SHOTS_TAG}-` : "";
function shooter(page: Page, lang: Lang, width: number) {
  return async (name: string) => {
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${DIR}/k5-${TAG}${name}-${lang}-${width}.png`, fullPage: false, animations: "disabled" });
  };
}

/** A PNG of `width` by `height`: a two-colour gradient with a soft band, drawn here (the mock's pictures have no files). */
function art(width: number, height: number, hue: number): Buffer {
  const rows = Buffer.alloc(height * (width * 3 + 1));
  const [r1, g1, b1] = hslToRgb(hue, 0.65, 0.45), [r2, g2, b2] = hslToRgb((hue + 50) % 360, 0.7, 0.62);
  for (let y = 0; y < height; y++) {
    rows[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const along = (x / width) * 0.7 + (y / height) * 0.3;
      const band = Math.max(0, 1 - Math.abs(y / height - 0.62 - 0.12 * Math.sin((x / width) * Math.PI * 2)) * 6) * 0.35;
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rows[at] = Math.min(255, Math.round(r1 + (r2 - r1) * along + 255 * band * 0.5));
      rows[at + 1] = Math.min(255, Math.round(g1 + (g2 - g1) * along + 255 * band * 0.5));
      rows[at + 2] = Math.min(255, Math.round(b1 + (b2 - b1) * along + 255 * band * 0.5));
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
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
/** The mock's pictures' sizes, by the id's first digits (pages-kit5.ts SEEDED); an uploaded one is the banner sent. */
const SEEDED_SIZES = [[1200, 400], [1024, 1024], [1600, 900], [800, 1200], [1200, 400], [640, 640], [1920, 1080], [1200, 480], [512, 512], [1280, 720], [900, 300]];
const ART = new Map<string, Buffer>();
const BANNER = art(960, 320, 265);
// Pictures from the mock's picture host, and Discord's default avatars through the image proxy: drawn here.
test.beforeEach(async ({ page }) => {
  await page.route("https://pictures.mock.camelai.test/**", async route => {
    const id = /\/p\/(pic_[a-z2-7]+)\.png/.exec(route.request().url())?.[1] ?? "";
    const seeded = /^pic_seed([a-k])/.exec(id);
    const at = seeded ? "abcdefghijk".indexOf(seeded[1]!) : -1;
    if (!ART.has(id)) {
      const [w, h] = SEEDED_SIZES[at] ?? [0, 0];
      ART.set(id, at >= 0 ? art(Math.round(w! / 4), Math.round(h! / 4), (at * 37 + 190) % 360) : BANNER);
    }
    await route.fulfill({ status: 200, contentType: "image/png", body: ART.get(id)! });
  });
  await page.route("**/api/pages/img?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("u") ?? "";
    const avatar = /\/embed\/avatars\/(\d)\.png/.exec(target);
    if (!avatar) return route.fulfill({ status: 404 });
    await route.fulfill({ status: 200, contentType: "image/png", body: art(64, 64, Number(avatar[1]) * 60 + 20) });
  });
});
/** The mock's steering of uploads (pages-kit5.ts, `window.mockPictures`). */
const pictures = (page: Page, call: "hold" | "release" | "refuseNext") => page.evaluate(name => (window as unknown as { mockPictures: Record<string, () => void> }).mockPictures[name]!(), call);
/** Its opening zoom done, so it is where it stays. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);
/** No toast left from before, so each picture shows its own. The pointer leaves first: a toast under it waits. */
const toastsGone = async (page: Page) => {
  await page.mouse.move(1, 1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
};
const done = (page: Page, words: string) => expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: words })).toBeVisible();

async function open(page: Page, id: string, lang: Lang, width: number, ready: string, extra = "") {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 960 });
  await page.goto(dashboard(id, lang) + extra);
  await expect(page.locator(ready).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

/** Each button's words whole in it (never squeezed or cut), and every button inside the box's width. */
const wholeButtons = (box: Locator) => box.evaluate(at => {
  const edge = at.getBoundingClientRect();
  return [...at.querySelectorAll("button")].flatMap(button => {
    if (!button.getClientRects().length) return [];
    const place = button.getBoundingClientRect();
    return [
      ...button.scrollWidth > button.clientWidth + 1 ? [`cut: ${button.textContent}`] : [],
      ...place.right > edge.right + 0.5 || place.left < edge.left - 0.5 ? [`outside: ${button.textContent}`] : [],
    ];
  });
});
/**
 * Round 3 (critic 1, item 1): the toast that says `words` lies clear of `what` (the buttons pressed, a window's
 * footer): wholly above it or under it. Read once the toast has settled where it goes.
 */
async function toastClear(page: Page, words: string, what: Locator) {
  const toast = page.locator("[data-sonner-toast]", { hasText: words });
  await expect.poll(async () => {
    const [a, b] = await Promise.all([toast.boundingBox(), what.boundingBox()]);
    return a && b ? a.y + a.height <= b.y + 0.5 || a.y >= b.y + b.height - 0.5 : false;
  }, { timeout: 5000 }).toBe(true);
}

/** Round 5: `at` brought to the top (or middle) of what scrolls, so a shot shows its own subject even when it was in view. */
const scrollTo = (at: Locator, block: "start" | "center" = "start") => at.evaluate((el, where) => {
  (el as HTMLElement).style.scrollMarginTop = "16px";
  el.scrollIntoView({ block: where as ScrollLogicalPosition });
}, block);
/** Round 5 (critic 2, item 2): a button that shows its check keeps its words, seen. */
const doneWithWords = (button: Locator) => button.evaluate(at => {
  const words = [...at.querySelectorAll(":scope > span")].find(one => (one.textContent ?? "").trim());
  return at.querySelector(".dash-btn-done") !== null && words !== undefined && getComputedStyle(words).opacity === "1";
});

/** A list row's own button (its words), not its handle ("Move …"). */
const rowButton = (at: Locator, words: string) => at.locator(".dash-open", { hasText: words });

for (const lang of ["en", "fr", "ja"] as const) {
  for (const width of [1920, 1440, 1100, 390]) {
    const phone = width < 560;
    test.describe(`${lang} ${width}`, () => {
      // Round 3: a phone's pictures are a touch screen's (no hover, a finger's pointer), as people see them.
      test.use({ hasTouch: phone });

      test(`kit 5 welcome: Send me a test beside Save, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-welcome", lang, width, ".dash-form-acts");
        // A phone's pictures are a touch screen's: nothing is hovered.
        expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(phone);
        const welcome = page.locator(".dash-form").first();
        const acts = welcome.locator(".dash-form-acts");
        // The test first, grey; the form's own Save last, blurple.
        await expect(acts.getByRole("button")).toHaveText(["Send me a test", "Save"]);
        await expect(acts.getByRole("button").last()).toHaveAttribute("data-variant", "blurple");
        expect(await wholeButtons(acts)).toEqual([]);
        await acts.scrollIntoViewIfNeeded();
        await shot("01-welcome");

        // The announcement: two Submits before its own button, all in one row; a Submit asks first with its own words.
        const announce = page.locator(".dash-form").nth(1);
        await expect(announce.locator(".dash-form-acts").getByRole("button")).toHaveText(["Send me a test", "Post it now", "Schedule"]);
        expect(await wholeButtons(announce.locator(".dash-form-acts"))).toEqual([]);
        await announce.getByLabel("Title", { exact: true }).fill("Game night moved to Saturday");
        await announce.getByLabel("Message", { exact: true }).fill("Same time, same place. Bring snacks!");
        await announce.locator(".dash-form-acts").scrollIntoViewIfNeeded();
        await shot("02-announcement");
        await announce.getByRole("button", { name: "Post it now" }).click();
        const ask = page.getByRole("alertdialog");
        await expect(ask).toContainText("It goes to everyone in #announcements.");
        await expect(ask.getByRole("button", { name: "Post it now" })).toBeVisible();
        await still(ask);
        // Round 5 (critic 2, item 9) as the approved confirm now has it: on a computer its two buttons are equal, packed right.
        if (!phone) {
          const [cancel, act, foot] = await Promise.all([ask.getByRole("button", { name: say(lang, "Go back") }).boundingBox(), ask.getByRole("button", { name: "Post it now" }).boundingBox(), ask.locator(".dash-modal-foot").boundingBox()]);
          expect(Math.abs(act!.x + act!.width - (foot!.x + foot!.width))).toBeLessThan(1);
          // The approved confirm: two equal buttons, "Go back" at the left and the action at the right.
          expect(Math.abs(cancel!.width - act!.width)).toBeLessThan(1);
          expect(cancel!.x + cancel!.width).toBeLessThanOrEqual(act!.x);
        }
        await shot("03-submit-confirm");
        await ask.getByRole("button", { name: "Post it now" }).click();
        await done(page, "Posted in #announcements.");
        // It worked: the check on the button pressed (read first: it shows for 2 seconds), its words beside it; the
        // form starts again (it doesn't keep).
        await expect(announce.getByRole("button", { name: "Post it now" }).locator(".dash-btn-done")).toBeVisible();
        expect(await doneWithWords(announce.getByRole("button", { name: "Post it now" }))).toBe(true);
        await expect(ask).toHaveCount(0);
        await expect(announce.getByLabel("Title", { exact: true })).toHaveValue("");
        // Round 3: the toast is clear of the buttons pressed.
        await toastClear(page, "Posted in #announcements.", announce.locator(".dash-form-acts"));
        await shot("04-submit-done");
        await toastsGone(page);

        // Typed: the form is unsaved; a test sends what it shows and keeps it, the check on the test's button.
        const message = welcome.getByLabel("Message", { exact: true });
        await message.fill("Hey {user}, welcome to **{server}**! Read #rules first.");
        await expect(page.locator(".dash-save-box")).toBeVisible();
        await acts.scrollIntoViewIfNeeded();
        await shot("05-typed");
        await acts.getByRole("button", { name: "Send me a test" }).click();
        await done(page, "Sent you a test in your DMs.");
        await expect(acts.getByRole("button", { name: "Send me a test" }).locator(".dash-btn-done")).toBeVisible();
        await expect(acts.getByRole("button", { name: "Save" }).locator(".dash-btn-done")).toHaveCount(0);
        await expect(message).toHaveValue("Hey {user}, welcome to **{server}**! Read #rules first.");
        await expect(page.locator(".dash-save-box")).toBeVisible();
        await shot("06-test-done");
        await toastsGone(page);

        // Saved: the bar goes, the form shows what was saved, the check on Save.
        await acts.getByRole("button", { name: "Save" }).click();
        await done(page, "Saved. New members get this message.");
        await expect(page.locator(".dash-save-box")).toHaveCount(0);
        await expect(message).toHaveValue("Hey {user}, welcome to **{server}**! Read #rules first.");
        await expect(acts.getByRole("button", { name: "Save" }).locator(".dash-btn-done")).toBeVisible();
        await shot("07-saved");
      });

      test(`kit 5 reaction roles: a window's footer holds its Form's buttons, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-roles", lang, width, ".dash-list");
        await shot("10-roles");
        await page.getByRole("button", { name: /Pick your colour/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Pick your colour");
        await still(dialog);
        // The footer: Delete panel on the left, the form's Save and post then Save on the right; none in the body.
        const foot = dialog.locator(".dash-window-foot");
        await expect(foot.getByRole("button")).toHaveText(["Delete panel", "Save and post", "Save"]);
        await expect(dialog.locator(".dash-window-body").getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
        expect(await wholeButtons(foot)).toEqual([]);
        // Round 5 (critic 2, item 3): on a phone, three buttons that can't share the line with 16px at their sides
        // leave it compactly: Save alone on top, the footer's width; the others on one line under it, Delete last.
        if (phone) {
          await expect(foot).toHaveAttribute("data-stack", "");
          const [save, post, del, all] = await Promise.all([foot.getByRole("button", { name: "Save", exact: true }).boundingBox(), foot.getByRole("button", { name: "Save and post" }).boundingBox(),
            foot.getByRole("button", { name: "Delete panel" }).boundingBox(), foot.boundingBox()]);
          expect(save!.y).toBeLessThan(post!.y);
          expect(Math.abs(post!.y - del!.y)).toBeLessThan(1);
          expect(del!.x).toBeGreaterThan(post!.x);
          expect(save!.width).toBeGreaterThan(all!.width - 40);
          expect(save!.height).toBeLessThan(41);
          expect(all!.height).toBeLessThan(130);
        }
        if (!phone) {
          const [del, post] = await Promise.all([foot.getByRole("button", { name: "Delete panel" }).boundingBox(), foot.getByRole("button", { name: "Save and post" }).boundingBox()]);
          expect(post!.x - (del!.x + del!.width)).toBeGreaterThan(40);
        }
        await shot("11-panel-footer");

        // Changed: the bar says so with Reset, and no second Save (the footer's is under it).
        await dialog.getByLabel("Title", { exact: true }).fill("Pick a colour role");
        const bar = dialog.locator(".dash-save-box");
        await expect(bar).toBeVisible();
        await expect(bar.locator(".dash-save-reset")).toBeVisible();
        await expect(bar.locator(".dash-save-do")).toHaveCount(0);
        await shot("12-panel-unsaved");
        // Delete panel would act on what is saved: held back, the bar red.
        await foot.getByRole("button", { name: "Delete panel" }).click();
        await expect(bar).toHaveAttribute("data-asked", "");
        await expect(page.getByRole("alertdialog")).toHaveCount(0);
        await shot("13-panel-held");
        await expect(bar).not.toHaveAttribute("data-asked", { timeout: 5000 });

        // Save and post: one call with the form's values, the check on its own button, the bar gone, the row's line new.
        await foot.getByRole("button", { name: "Save and post" }).click();
        await done(page, "Saved and posted in #roles.");
        await expect(foot.getByRole("button", { name: "Save and post" }).locator(".dash-btn-done")).toBeVisible();
        expect(await doneWithWords(foot.getByRole("button", { name: "Save and post" }))).toBe(true);
        await expect(bar).toHaveCount(0);
        await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Pick a colour role");
        await toastClear(page, "Saved and posted in #roles.", foot);
        await shot("14-save-and-post-done");
        await toastsGone(page);

        // The keyboard's ring on the footer's Save: it has room inside the footer.
        await dialog.getByLabel("Title", { exact: true }).focus();
        await foot.getByRole("button", { name: "Save", exact: true }).focus();
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        await expect(foot.getByRole("button", { name: "Save", exact: true })).toBeFocused();
        await shot("15-footer-ring");
      });

      test(`kit 5 tickets: a category's window over its panel's, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(240_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-tickets", lang, width, ".dash-list");
        await page.getByRole("button", { name: /Support tickets/ }).click();
        const windows = page.locator(".dash-window");
        const outer = windows.first();
        await expect(outer.getByLabel("Panel title", { exact: true })).toHaveValue("Need a hand? Pick a category.");
        await expect(outer.locator(".dash-grip")).toHaveCount(3);
        await still(outer);
        // The panel: its categories in order, then its form; the form's Save in the footer, Post it now on its left.
        await expect(outer.locator(".dash-window-foot").getByRole("button")).toHaveText(["Send me a test", "Save and post", "Save"]);
        expect(await wholeButtons(outer.locator(".dash-window-foot"))).toEqual([]);
        await shot("20-panel");

        // An edit to the panel, then a category opened over it: the panel's window stays as it is under it.
        await outer.getByLabel("Panel title", { exact: true }).fill("Need help? Pick one.");
        await rowButton(outer, "Bug report").click();
        await expect(windows).toHaveCount(2);
        const inner = windows.nth(1);
        await expect(inner.getByLabel("Name", { exact: true })).toHaveValue("Bug report");
        await still(inner);
        if (!phone) await expect(outer).toHaveCSS("opacity", "0");
        const back = say(lang, "Back to {title}", { title: "Panel" });
        await expect(inner.getByRole("button", { name: back })).toHaveCount(1);
        await shot("21-stack");

        // The back arrow by the keyboard: the first stop in the window (a phone's is in its header), with its ring.
        await inner.focus();
        await page.keyboard.press("Tab");
        await expect(inner.getByRole("button", { name: back })).toBeFocused();
        await shot("22-back-focused");

        // Its own form: a question added, then saved from its footer, the check on Save; the panel's list follows.
        await inner.getByRole("button", { name: "Add a question" }).click();
        // The new row's first field takes the focus once it is drawn: typed before, a space would press Add again.
        await expect(inner.locator(".dash-flist-row").nth(2).locator("input").first()).toBeFocused();
        await page.keyboard.type("Which version are you on?");
        await expect(inner.locator(".dash-save-box")).toBeVisible();
        // Its unsaved changes hold its own close: Escape shakes its bar, both windows stay.
        await page.keyboard.press("Escape");
        await expect(inner.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
        await expect(windows).toHaveCount(2);
        await shot("23-category-unsaved");
        await inner.locator(".dash-window-foot").getByRole("button", { name: "Save", exact: true }).click();
        await done(page, "Saved. 3 questions.");
        await expect(inner.locator(".dash-window-foot").getByRole("button", { name: "Save", exact: true }).locator(".dash-btn-done")).toBeVisible();
        await toastClear(page, "Saved. 3 questions.", inner.locator(".dash-window-foot"));
        // Round 3: the window's head follows its list: it says what its own save changed.
        await expect(inner.locator(".dash-window-sub")).toContainText("3 questions");
        await shot("24-category-saved");
        await toastsGone(page);

        // Escape closes the top window only: the panel's is back with its edit, its list says 3 questions, and the
        // focus is on the row the category was opened from.
        await page.keyboard.press("Escape");
        await expect(windows).toHaveCount(1);
        await expect(outer).toHaveCSS("opacity", "1");
        await expect(outer.getByLabel("Panel title", { exact: true })).toHaveValue("Need help? Pick one.");
        await expect(rowButton(outer, "Bug report")).toBeFocused();
        await expect(outer.locator(".dash-list").first()).toContainText("3 questions");
        await shot("25-back");

        // The arrow (a phone's in its header) closes it too.
        await rowButton(outer, "Billing").click();
        await expect(windows).toHaveCount(2);
        await windows.nth(1).getByRole("button", { name: back }).click();
        await expect(windows).toHaveCount(1);
        await expect(rowButton(outer, "Billing")).toBeFocused();
      });

      test(`kit 5 r2 welcome card: picture fields and the card's preview, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(240_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-card", lang, width, ".dash-form-preview");
        const card = page.locator(".dash-form").first();
        // The banner, filled from what is saved; the preview's card with the thumbnail and the banner together (§5).
        await expect(card.locator(".dash-picture-img img")).toBeVisible();
        await expect(card.locator(".dash-dcm-embed.has-thumb .dash-dcm-embed-image img")).toBeVisible();
        await expect(card.locator(".dash-form-preview-note")).toHaveCount(0);
        await card.locator(".dash-dcm-embed").scrollIntoViewIfNeeded();
        await shot("30-card");
        await scrollTo(card.locator(".dash-picture"));
        await shot("31-card-picture");

        // The goodbye card's banner is empty: the drop area, and the link to the server's pictures.
        const bye = page.locator(".dash-form").nth(1);
        const drop = bye.locator(".dash-picture-drop");
        await expect(drop).toBeVisible();
        await scrollTo(drop, "center");
        // On a computer the page may not scroll between 31 and 32: the pointer over the drop area lights it.
        if (!phone) await drop.hover();
        await shot("32-picture-empty");
        await bye.getByRole("button", { name: say(lang, "or pick one this server has") }).click();
        const menu = page.locator(".dash-picture-menu");
        await expect(menu.locator(".dash-picture-count")).toHaveText(say(lang, "{used} of {max}", { used: "11", max: "50" }));
        await expect(menu.locator(".dash-picture-tile img").first()).toBeVisible();
        await still(menu);
        // Round 5 (critic 2, item 5): 16px from a phone's edges.
        if (phone) {
          const box = await menu.boundingBox();
          expect(box!.x).toBeGreaterThanOrEqual(15.5);
          expect(box!.x + box!.width).toBeLessThanOrEqual(width - 15.5);
        }
        await shot("33-picture-list");
        // A picture's bin asks first, in the list itself.
        await menu.locator(".dash-picture-tile").nth(2).hover();
        await menu.getByRole("button", { name: say(lang, "Remove picture {number}", { number: "2" }) }).click();
        await expect(menu.getByText(say(lang, "Remove this picture? Messages already posted keep it."))).toBeVisible();
        await shot("34-picture-remove-ask");
        await menu.getByRole("button", { name: say(lang, "Cancel") }).click();
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);

        // Uploading: held part way, the faded picture over its bar; then filled with Change and Remove.
        await pictures(page, "hold");
        await bye.locator('input[type="file"]').setInputFiles({ name: "goodbye.png", mimeType: "image/png", buffer: BANNER });
        await expect(bye.locator('.dash-picture-bar[role="progressbar"]')).toBeVisible();
        await bye.locator(".dash-picture").scrollIntoViewIfNeeded();
        await shot("35-picture-uploading");
        await pictures(page, "release");
        await expect(bye.getByRole("button", { name: say(lang, "Change") })).toBeVisible();
        await expect(bye.locator(".dash-picture-img img")).toBeVisible();
        await shot("36-picture-filled");
        // Change: the server's pictures, the new one first and picked, "12 of 50".
        await bye.getByRole("button", { name: say(lang, "Change") }).click();
        await expect(menu.locator(".dash-picture-count")).toHaveText(say(lang, "{used} of {max}", { used: "12", max: "50" }));
        await expect(menu.locator(".dash-picture-tile.is-on")).toHaveCount(1);
        await expect(menu.locator(".dash-picture-tile img").first()).toBeVisible();
        await still(menu);
        await shot("36b-picture-change");
        await page.keyboard.press("Escape");
        await expect(menu).toHaveCount(0);

        // Refused by the server: its words under the field, the field as it was.
        await bye.getByRole("button", { name: say(lang, "Remove") }).click();
        await expect(bye.locator(".dash-picture-drop")).toBeVisible();
        await pictures(page, "refuseNext");
        await bye.locator('input[type="file"]').setInputFiles({ name: "nope.png", mimeType: "image/png", buffer: BANNER });
        await expect(bye.locator(".dash-picture .dash-error")).toHaveText("This picture can't be used here.");
        await expect(bye.locator(".dash-picture-drop")).toBeVisible();
        await shot("37-picture-refused");
      });

      test(`kit 5 r2 picture upload off, ${lang} ${width}`, async ({ page }) => {
        const shot = shooter(page, lang, width);
        await open(page, "k5-card", lang, width, ".dash-picture-off", "&mockPictures=off");
        await expect(page.locator(".dash-picture-off").first()).toHaveText(say(lang, "Picture upload isn't on yet."));
        await expect(page.locator(".dash-picture-drop, .dash-picture-btn")).toHaveCount(0);
        await page.locator(".dash-picture-off").first().scrollIntoViewIfNeeded();
        await shot("38-picture-off");
      });

      test(`kit 5 r2 server board: lit row, zones, pinned switches, number boxes, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-board", lang, width, ".dash-table");
        await shot("40-board");
        const lit = page.locator("tr.is-lit");
        await expect(lit).toHaveCount(1);
        await expect(lit).toHaveAttribute("aria-current", "true");
        // Round 5 (critic 2, item 10): it says "You" in words too.
        await expect(lit.locator(".dash-you")).toHaveText(say(lang, "You"));
        await scrollTo(page.getByRole("region", { name: "Leaderboard" }));
        await shot("41-leaderboard");
        // Times on the server's clock, named after the column's label.
        const posts = page.locator(".dash-table").nth(1);
        await expect(posts.locator("th").nth(1)).toContainText("·");
        await scrollTo(posts);
        await shot("42-zones");
        // A row whose channel is gone: its switch faded, and pressing it does nothing.
        await expect(posts.locator('tbody tr').nth(2).getByRole("switch")).toBeDisabled();
        const log = page.locator(".dash-listbox").first();
        await scrollTo(log);
        await shot("43-log");
        const xp = page.locator(".dash-form").filter({ has: page.locator('input[type="number"]') });
        await scrollTo(xp);
        const box = await xp.locator('input[type="number"]').first().boundingBox();
        expect(box!.width).toBeLessThanOrEqual(121);
        await shot("44-xp");
        await page.getByRole("button", { name: /ticket-0412/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.locator(".dash-table")).toBeVisible();
        await still(dialog);
        await shot("45-ticket-window");
        // Round 5 (critic 2, item 6): the answers start where the facts' values do.
        const [fact, answer] = await Promise.all([dialog.locator(".dash-fact-value").first().boundingBox(), dialog.locator(".dash-table tbody td").nth(1).locator(".dash-cell-text").boundingBox()]);
        expect.soft(Math.abs(fact!.x - answer!.x), `facts at ${fact!.x}, answers at ${answer!.x}`).toBeLessThan(1.5);
      });

      test(`kit 5 r2 test form: a live Tag and Text after typing, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-test", lang, width, ".dash-form-live");
        const tryIt = page.locator(".dash-form").first();
        await expect(tryIt.locator(".dash-form-live .dash-tag")).toContainText("Type a message");
        await tryIt.scrollIntoViewIfNeeded();
        await shot("50-test");
        await tryIt.getByLabel("Message", { exact: true }).fill("what's the server ip?");
        await expect(tryIt.locator(".dash-form-live .dash-tag")).toContainText('"ip" answers', { timeout: 5000 });
        await expect(tryIt.locator(".dash-form-preview .dash-dcm")).toContainText("play.dicegoblins.gg");
        // It tries something: nothing in it is unsaved.
        await expect(tryIt.locator(".dash-form-preview-note")).toHaveCount(0);
        await expect(page.locator(".dash-save-box")).toHaveCount(0);
        await shot("51-test-answer");
        await tryIt.getByText("Explain why", { exact: true }).click();
        await expect(tryIt.locator(".dash-form-text")).toBeVisible();
        await shot("52-test-why");

        // Kit 4's quirk, fixed: right after Add, a typed space goes to the new row, never to Add a second time.
        const rolls = page.locator(".dash-flist").first();
        const rows = rolls.locator(".dash-flist-row");
        const count = await rows.count();
        await rolls.getByRole("button", { name: "Add a roll" }).focus();
        await page.keyboard.press("Enter");
        await page.keyboard.type(" Fire");
        await expect(rows).toHaveCount(count + 1);
        await expect(rows.last().locator("input").first()).toHaveValue(" Fire");
      });

      test(`kit 5 r2 Discord forms: on the page, live in a form, in a window, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-forms", lang, width, ".dash-dmo");
        await expect(page.locator(".dash-dmo").first()).toContainText("Bug report");
        await shot("60-modal-page");
        const edit = page.locator(".dash-form").first();
        await edit.locator(".dash-form-preview").scrollIntoViewIfNeeded();
        await shot("61-modal-live");
        await edit.getByLabel("Form title", { exact: true }).fill("Report a bug");
        await expect(edit.locator(".dash-form-preview .dash-dmo-title")).toHaveText("Report a bug", { timeout: 5000 });
        await expect(edit.locator(".dash-form-preview-note")).toHaveText(say(lang, "Not saved yet"));
        await shot("62-modal-live-typed");
        await page.getByRole("button", { name: /Staff application/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.locator(".dash-dmo")).toBeVisible();
        await still(dialog);
        await shot("63-modal-window");
      });

      // The §5 fixes the lead added last (with SHOTS_TAG=before on the build before them, for the before pictures).
      test(`kit 5 r2 §5: rolls sized by max, a filter's choice, a window's facts, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-test", lang, width, ".dash-flist");
        const rolls = page.locator(".dash-flist").first();
        await rolls.scrollIntoViewIfNeeded();
        await shot("70-rolls");
        await open(page, "k5-board", lang, width, ".dash-table");
        const log = page.locator(".dash-listbox").first();
        // Round 5: a choice picked in the filter, so the shot isn't 43's: the closed filter shows it, the log follows.
        await log.locator(".dash-filter").click();
        await page.getByRole("option", { name: "Bad words" }).click();
        await expect(log.locator(".dash-filter")).toContainText("Bad words");
        await expect(log.locator(".dash-table tbody tr")).toHaveCount(1);
        await scrollTo(log);
        await shot("71-filter");
        await page.getByRole("button", { name: /ticket-0412/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.locator(".dash-table")).toBeVisible();
        await still(dialog);
        // Round 5: scrolled to its end, its questions and answers, so the shot isn't 45's.
        await dialog.locator(".dash-window-body").evaluate(el => { el.scrollTop = el.scrollHeight; });
        await shot("72-facts");
      });

      // A fold straight in a window's body keeps its height: opened, it is taller than its head and shows its content.
      test(`kit 5 followup: a fold in a tall window opens whole, ${lang} ${width}`, async ({ page }) => {
        const shot = shooter(page, lang, width);
        await open(page, "k5-board", lang, width, ".dash-table");
        await page.getByRole("button", { name: /ticket-0412/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog.locator(".dash-table")).toBeVisible();
        await still(dialog);
        const fold = dialog.locator(".dash-fold").first();
        const head = fold.locator(".dash-fold-head");
        await fold.scrollIntoViewIfNeeded();
        const closed = (await fold.boundingBox())!;
        await head.click();
        await expect(head).toHaveAttribute("aria-expanded", "true");
        await expect(fold).toHaveClass(/is-still/);
        const last = fold.getByText("Glad that worked. Closing this ticket.");
        await expect(last).toBeVisible();
        await last.scrollIntoViewIfNeeded();
        const [opened, headBox, lastBox] = await Promise.all([fold.boundingBox(), head.boundingBox(), last.boundingBox()]);
        expect(opened!.height, "taller than its head").toBeGreaterThan(headBox!.height + 100);
        expect(opened!.height).toBeGreaterThan(closed.height + 100);
        // Its last line lies inside the fold, not cut off below it.
        expect(lastBox!.y + lastBox!.height).toBeLessThanOrEqual(opened!.y + opened!.height + 0.5);
        await fold.scrollIntoViewIfNeeded();
        await shot("90-window-fold");
      });

      // Round 3: a live Discord layout beside its form (the streams critic's split words), a role longer than its cell,
      // and a shop of cards three across (the lead's).
      test(`kit 5 r3: a live alert's words, a role in a cell, cards with tags, ${lang} ${width}`, async ({ page }) => {
        test.setTimeout(180_000);
        const shot = shooter(page, lang, width);
        await open(page, "k5-test", lang, width, ".dash-form-preview .dash-dcm-section");
        const alert = page.locator(".dash-form").filter({ has: page.locator(".dash-dcm-section") });
        // A section's words keep at least their longest word's width: none is split inside.
        const words = alert.locator(".dash-dcm-section-text").first();
        const [text, longest] = await words.evaluate(at => {
          const range = document.createRange();
          let most = 0;
          for (const node of [...at.querySelectorAll("*")].flatMap(one => [...one.childNodes]).filter(one => one.nodeType === Node.TEXT_NODE)) {
            const words = (node.textContent ?? "").split(/\s+/);
            let from = 0;
            for (const word of words) {
              const at2 = (node.textContent ?? "").indexOf(word, from);
              if (!word || at2 < 0) continue;
              range.setStart(node, at2); range.setEnd(node, at2 + word.length);
              most = Math.max(most, ...[...range.getClientRects()].map(rect => rect.width));
              if (range.getClientRects().length > 1) most = Infinity;
              from = at2 + word.length;
            }
          }
          return [at.getBoundingClientRect().width, most];
        });
        expect(longest).toBeLessThanOrEqual(text + 0.5);
        // Round 4 (the lead's): beside its button the words keep 200px; with less room the button goes under them, as
        // wide as the section. On a phone it is under them.
        const placed = await alert.locator(".dash-form-preview .dash-dcm-section.has-button").first().evaluate(at => {
          const section = at.getBoundingClientRect(), button = at.querySelector(".dash-dcm-btn")!.getBoundingClientRect();
          const text = at.querySelector(".dash-dcm-section-text")!.getBoundingClientRect();
          return { beside: button.top < text.bottom - 0.5, text: text.width, under: button.top >= text.bottom, full: Math.abs(button.width - section.width) <= 0.5 };
        });
        expect(placed.beside ? placed.text >= 199.5 : placed.under && placed.full).toBe(true);
        if (phone) expect(placed.beside).toBe(false);
        // Round 5: where a button fits beside 200px of words (the watch party's "Join" at 1440 and 1920), it stays
        // there at its own width.
        if (width >= 1440) {
          const join = await alert.locator(".dash-form-preview .dash-dcm-section.has-button").nth(1).evaluate(at => {
            const button = at.querySelector(".dash-dcm-btn")!.getBoundingClientRect(), text = at.querySelector(".dash-dcm-section-text")!.getBoundingClientRect();
            return { beside: button.top < text.bottom - 0.5, narrow: button.width < 120 };
          });
          expect(join).toEqual({ beside: true, narrow: true });
        }
        await alert.locator(".dash-form-preview").scrollIntoViewIfNeeded();
        await shot("80-alert-preview");

        await open(page, "k5-board", lang, width, ".dash-table");
        const roles = page.locator(".dash-table-wrap").filter({ hasText: "Members" }).last();
        await scrollTo(roles, "center");
        // The long role is cut with "…" inside its cell, never over the next column.
        const cut = await roles.locator("td .dash-cell-text").evaluateAll(all => all.filter(one => one.querySelector(".dash-dcm-mention")).map(one => {
          const cell = one.closest("td")!.getBoundingClientRect(), box = one.getBoundingClientRect();
          return box.right <= cell.right + 0.5 && getComputedStyle(one).textOverflow === "ellipsis";
        }));
        expect(cut.length).toBeGreaterThan(0);
        expect(cut.every(Boolean)).toBe(true);
        await shot("81-role-cell");
        const shop = page.locator(".dash-list.dash-cards").last();
        await scrollTo(shop);
        // Every price tag whole, and each card's name at its left edge.
        expect(await shop.locator(".dash-tag").evaluateAll(all => all.filter(one => one.scrollWidth > one.clientWidth + 1).map(one => one.textContent))).toEqual([]);
        const lefts = await shop.locator(":scope > .dash-item").evaluateAll(all => all.map(card => {
          const name = card.querySelector(".dash-row-lead")!.getBoundingClientRect(), box = card.getBoundingClientRect();
          return Math.round(name.left - box.left);
        }));
        expect(new Set(lefts).size).toBe(1);
        await shot("82-shop-cards");
      });
    });
  }
}
