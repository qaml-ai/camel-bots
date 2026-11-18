import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Kit 5 on the mock's kit 5 pages (`?mockPages=kit5`, api/mock/pages-kit5.ts; the kit 5 spec, sections 1 to 3): a page
 * Form with "Send me a test" (it keeps what the form shows) beside its Save, the test's check on the button pressed; a
 * reaction-roles panel's window whose footer holds its Form's "Save and post" and "Save" on the right and "Delete panel"
 * on the left, the unsaved bar without a second Save; a ticket panel's window whose categories open a category's
 * window over it (the stack on a computer and a phone, the back arrow by the keyboard, Escape closing the top one only,
 * the focus back on the row, the panel's edits kept). Dark at 1920, 1440, 1100 and 390, in English, French and
 * Japanese. Into SHOTS_DIR as k5-<shot>-<lang>-<width>.png.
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
function shooter(page: Page, lang: Lang, width: number) {
  return async (name: string) => {
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${DIR}/k5-${name}-${lang}-${width}.png`, fullPage: false, animations: "disabled" });
  };
}
/** Its opening zoom done, so it is where it stays. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);
/** No toast left from before, so each picture shows its own. The pointer leaves first: a toast under it waits. */
const toastsGone = async (page: Page) => {
  await page.mouse.move(1, 1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
};
const done = (page: Page, words: string) => expect(page.locator('[data-sonner-toast][data-type="success"]', { hasText: words })).toBeVisible();

async function open(page: Page, id: string, lang: Lang, width: number, ready: string) {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 960 });
  await page.goto(dashboard(id, lang));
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
/** A list row's own button (its words), not its handle ("Move …"). */
const rowButton = (at: Locator, words: string) => at.locator(".dash-open", { hasText: words });

for (const lang of ["en", "fr", "ja"] as const) {
  for (const width of [1920, 1440, 1100, 390]) {
    const phone = width < 560;

    test(`kit 5 welcome: Send me a test beside Save, ${lang} ${width}`, async ({ page }) => {
      test.setTimeout(180_000);
      const shot = shooter(page, lang, width);
      await open(page, "k5-welcome", lang, width, ".dash-form-acts");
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
      await shot("03-submit-confirm");
      await ask.getByRole("button", { name: "Post it now" }).click();
      await done(page, "Posted in #announcements.");
      await expect(ask).toHaveCount(0);
      // It worked: the form starts again (it doesn't keep), the check on the button pressed.
      await expect(announce.getByLabel("Title", { exact: true })).toHaveValue("");
      await expect(announce.getByRole("button", { name: "Post it now" }).locator(".dash-btn-done")).toBeVisible();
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
      await expect(bar).toHaveCount(0);
      await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Pick a colour role");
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
  }
}
