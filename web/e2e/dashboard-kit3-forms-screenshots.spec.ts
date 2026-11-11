import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * Kit 3's picker fields, date and time fields, progress bars and the tables that scroll sideways on a phone, on the
 * mock's Giveaways page (`?mockPages=kit3`): at full size at 1920, 1440, 1100 and 390, in the chat's dashboard window
 * at 1440 and 390, in English, French and Japanese, and once in the light look. Dark is what people see. Into
 * SHOTS_DIR as kit3-<shot>-<lang>-<width>.png. Run with
 * `SHOTS=1 npx playwright test --project=screenshots e2e/dashboard-kit3-forms-screenshots.spec.ts`.
 */

const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";
test.skip(!process.env.SHOTS, "set SHOTS=1 to take screenshots");

const FULL = "/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit3&page=giveaways";
/** A box of chips opens from its arrow: a press in its middle may land on a chip's cross, which takes it off. */
const openChips = async (field: Locator) => {
  const box = await field.boundingBox();
  await field.click({ position: { x: box!.width - 20, y: box!.height / 2 } });
};
/** A method's done words: the toast at the bottom in the middle, in the success look, and the check on the button pressed. */
const doneShown = async (page: Page, button: Locator, words: string) => {
  const toast = page.locator('[data-sonner-toast][data-type="success"]', { hasText: words });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("data-y-position", "bottom");
  await expect(toast).toHaveAttribute("data-x-position", "center");
  await expect(button.locator(".dash-btn-done")).toBeVisible();
};
/** No toast left from before, so each picture shows its own. */
const toastsGone = (page: Page) => expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 15_000 });
/** Its opening zoom done, so it is where it stays. */
const still = (of: Locator) => of.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(one => one.finished.catch(() => null)))).then(() => undefined);

function shooter(page: Page, lang: string, width: number) {
  return async (name: string) => {
    await page.waitForTimeout(150);
    await page.screenshot({ path: `${DIR}/kit3-${name}-${lang}-${width}.png`, fullPage: false, animations: "disabled" });
  };
}

async function openPage(page: Page, lang: string, width: number, extra = "") {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 960 });
  await page.goto(`${FULL}${extra}&lang=${lang}`);
  await expect(page.getByRole("progressbar").first()).toBeVisible();
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

const WORDS = {
  en: { start: "Start a giveaway", ends: "Ends, time", next: "Next month" },
  fr: { start: "Start a giveaway", ends: "Ends, heure", next: "Mois suivant" },
  ja: { start: "Start a giveaway", ends: "Endsの時刻", next: "次の月" },
} as const;

for (const lang of ["en", "fr", "ja"] as const) {
  const widths = lang === "en" ? [1920, 1440, 1100, 390] : [1440, 390];
  for (const width of widths) {
    test(`kit 3 at full size, ${lang} ${width}`, async ({ page }) => {
      test.setTimeout(240_000);
      const shot = shooter(page, lang, width);
      const words = WORDS[lang];
      await openPage(page, lang, width);
      await shot("01-page");
      // The goals, the hosts' form and the leveling table further down.
      await page.getByRole("heading", { name: "Hosts" }).evaluate(el => el.scrollIntoView({ block: "start" }));
      await shot("02-hosts");
      await page.getByRole("heading", { name: "Leveling" }).evaluate(el => el.scrollIntoView({ block: "start" }));
      await shot("03-table");
      if (width < 600) {
        // On a phone the table scrolls sideways, its first column pinned and marked.
        const wrap = page.locator(".dash-table-wrap").last();
        await wrap.evaluate(el => { el.scrollLeft = 140; });
        await expect(wrap).toHaveAttribute("data-scrolled", "");
        await shot("04-table-scrolled");
        await wrap.evaluate(el => { el.scrollLeft = el.scrollWidth; });
        await shot("05-table-end");
        await wrap.evaluate(el => { el.scrollLeft = 0; });
      }

      // The hosts' form: people found by name, picked as chips; its day and its length of time.
      const hosts = page.getByRole("combobox", { name: "Who hosts", exact: true });
      await hosts.scrollIntoViewIfNeeded();
      await openChips(hosts);
      await page.getByRole("combobox", { name: lang === "en" ? "Search members" : lang === "fr" ? "Rechercher des membres" : "メンバーを検索" }).fill("mi");
      await expect(page.getByRole("option", { name: /Mika/ })).toBeVisible();
      await shot("06-members-search");
      await page.getByRole("option", { name: /Mika/ }).click();
      await page.getByRole("combobox", { name: lang === "en" ? "Search members" : lang === "fr" ? "Rechercher des membres" : "メンバーを検索" }).fill("");
      await shot("07-members-picked");
      await page.keyboard.press("Escape");
      await expect(page.locator(".dash-chip")).toHaveCount(3);
      await shot("08-members-chips");
      await page.locator(".dash-field.is-date button.dash-day").first().click();
      await expect(page.locator(".dash-cal")).toBeVisible();
      await still(page.locator(".dash-cal"));
      await shot("09-calendar-page");
      await page.keyboard.press("Escape");
      // Saved: the method's done words in the toast, a check on the form's button, and the field shows who was saved.
      const save = page.getByRole("button", { name: "Save", exact: true });
      const saveBox = await save.boundingBox();
      await save.click();
      await doneShown(page, save, "Saved. 3 hosts can run giveaways.");
      expect((await save.boundingBox())!.width).toBe(saveBox!.width);
      await expect(page.locator(".dash-chip")).toHaveCount(3);
      await shot("22-done-form");
      await expect(save.locator(".dash-btn-done")).toHaveCount(0, { timeout: 4000 });
      await toastsGone(page);

      // The window: empty, then each picker open, then filled in.
      await page.getByRole("button", { name: words.start }).first().scrollIntoViewIfNeeded();
      await page.getByRole("button", { name: words.start }).first().click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toBeVisible();
      await still(dialog);
      await shot("10-window");
      await dialog.getByLabel("Prize").fill("Nitro for a year");
      await dialog.locator("button.dash-day").click();
      await expect(page.locator(".dash-cal")).toBeVisible();
      await still(page.locator(".dash-cal"));
      await shot("11-calendar");
      // The keyboard is in the calendar, on today, and the arrows move it a day and a week.
      await expect(page.locator(".dash-cal-day.is-today")).toBeFocused();
      await page.keyboard.press("ArrowRight");
      await page.keyboard.press("ArrowDown");
      await expect(page.locator(".dash-cal-day:focus")).toHaveCount(1);
      await shot("12-calendar-keys");
      // Next month by the keyboard keeps the focus on it, so a second Enter goes on a month and picks nothing.
      await page.getByRole("button", { name: words.next }).focus();
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
      await expect(page.locator(".dash-cal")).toBeVisible();
      await expect(page.getByRole("button", { name: words.next })).toBeFocused();
      await page.getByRole("button", { name: lang === "en" ? "Previous month" : lang === "fr" ? "Mois précédent" : "前の月" }).click();
      await page.locator(".dash-cal-day:not(.is-other)", { hasText: /^14$/ }).click();
      const time = dialog.getByRole("combobox", { name: words.ends });
      await time.click();
      await expect(page.locator(".dash-time-menu")).toBeVisible();
      await shot("13-time");
      await time.fill(lang === "en" ? "6:30 PM" : "18:30");
      await time.press("Enter");
      await dialog.getByRole("combobox", { name: "Post it in" }).click();
      await expect(page.getByRole("option", { name: /giveaways/ })).toBeVisible();
      await shot("14-channel");
      await page.getByRole("option", { name: /giveaways/ }).click();
      await openChips(dialog.getByRole("combobox", { name: "Who can enter" }));
      await expect(page.getByRole("option", { name: /Server Booster/ })).toBeVisible();
      await page.getByRole("option", { name: /Server Booster/ }).click();
      await page.getByRole("option", { name: /Level 10/ }).click();
      await shot("15-roles");
      await page.keyboard.press("Escape");
      await openChips(dialog.getByRole("combobox", { name: "Entry rules" }));
      await page.getByRole("option", { name: /Has a verified email/ }).click();
      await shot("16-rules");
      await page.keyboard.press("Escape");
      await still(dialog);
      await shot("17-window-filled");
      // Sent with a must left empty: the field says so in place.
      await dialog.getByLabel("Prize").fill("");
      await dialog.getByRole("button", { name: words.start }).click();
      await expect(dialog.locator(".dash-error")).toBeVisible();
      await shot("18-window-problem");
      // Sent: the window closes, the method's done words show in the toast, and the button that opened it shows the check.
      await dialog.getByLabel("Prize").fill("Nitro for a year");
      await dialog.getByRole("button", { name: words.start }).click();
      await expect(dialog).toBeHidden();
      await doneShown(page, page.getByRole("button", { name: words.start }).first(), "Started. Nitro for a year is up for grabs.");
      await shot("19-done-window");
      await toastsGone(page);
      // A row's form in the table: the small size, and its done words by its button.
      const act = page.locator("td.dash-table-act").first();
      await act.scrollIntoViewIfNeeded();
      await act.getByRole("combobox").click();
      await page.getByRole("option", { name: /VIP/ }).click();
      await act.getByRole("button").last().click();
      await doneShown(page, act.getByRole("button").last(), "Gave them the role.");
      await shot("23-done-row");
    });
  }
}

test("kit 3: no list to pick from, and the server's words on a field", async ({ page }) => {
  test.setTimeout(120_000);
  for (const width of [1440, 390]) {
    const shot = shooter(page, "en", width);
    await openPage(page, "en", width, "&mockPickers=down");
    await page.getByRole("button", { name: "Start a giveaway" }).first().click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Prize").fill("Nitro for a year");
    await dialog.locator("button.dash-day").click();
    await page.getByRole("button", { name: "Next month" }).click();
    await page.locator(".dash-cal-day:not(.is-other)", { hasText: /^14$/ }).click();
    await dialog.getByRole("combobox", { name: "Post it in" }).click();
    await expect(page.getByRole("textbox", { name: "Channel ID" })).toBeVisible();
    await shot("20-fallback");
    // An id that isn't the server's: the server says so, under the field.
    await page.getByRole("textbox", { name: "Channel ID" }).fill("<#900000000000000099>");
    await page.getByRole("button", { name: "Add" }).click();
    await dialog.getByRole("button", { name: "Start a giveaway" }).click();
    await expect(dialog.getByText("That channel isn't in this server. Pick another.")).toBeVisible();
    await still(dialog);
    await shot("21-field-invalid");
  }
});

test("kit 3 in the chat's dashboard window", async ({ page }) => {
  test.setTimeout(180_000);
  for (const width of [1440, 390]) {
    const mobile = width < 600;
    await page.setViewportSize({ width, height: mobile ? 844 : 900 });
    const shot = shooter(page, "en", width);
    await page.goto("/?mock=seeded&fast&mockPages=kit3");
    await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
    await page.getByRole("combobox", { name: "Message camel-builder" }).fill("@mochi ");
    if (mobile) await page.getByRole("button", { name: "Try mochi in its test channel" }).click();
    const mochi = page.getByRole("region", { name: /^mochi's (test channel|dashboard)$/ });
    await expect(mochi).toBeVisible();
    await mochi.getByRole("navigation", { name: "Preview" }).getByRole("button", { name: /^Dashboard/ }).click();
    await mochi.getByRole("button", { name: /Giveaways$/ }).click();
    await expect(mochi.getByRole("progressbar").first()).toBeVisible();
    await expect(mochi.locator('[aria-busy="true"]')).toHaveCount(0);
    await shot("30-chat-page");
    await mochi.getByRole("heading", { name: "Leveling" }).scrollIntoViewIfNeeded();
    await mochi.locator(".dash-table-wrap").last().scrollIntoViewIfNeeded();
    await shot("31-chat-table");
    const wrap = mochi.locator(".dash-table-wrap").last();
    if (await wrap.evaluate(el => el.scrollWidth > el.clientWidth)) {
      await wrap.evaluate(el => { el.scrollLeft = 140; });
      await shot("32-chat-table-scrolled");
    }
    await mochi.getByRole("combobox", { name: "Who hosts", exact: true }).scrollIntoViewIfNeeded();
    await shot("33-chat-hosts");
    await mochi.getByRole("button", { name: "Start a giveaway" }).first().scrollIntoViewIfNeeded();
    await mochi.getByRole("button", { name: "Start a giveaway" }).first().click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await still(dialog);
    await shot("34-chat-window");
    await openChips(dialog.getByRole("combobox", { name: "Who can enter" }));
    await expect(page.getByRole("option", { name: /Server Booster/ })).toBeVisible();
    await shot("35-chat-roles");
    await page.keyboard.press("Escape");
    await dialog.locator("button.dash-day").click();
    await expect(page.locator(".dash-cal")).toBeVisible();
    await still(page.locator(".dash-cal"));
    await shot("36-chat-calendar");
  }
});

test("kit 3 in the light look (a check: dark is what people see)", async ({ page }) => {
  test.setTimeout(60_000);
  await openPage(page, "en", 1440);
  await page.evaluate(() => document.documentElement.classList.remove("dark", "discord"));
  const shot = shooter(page, "light", 1440);
  await shot("40-page");
  await page.getByRole("heading", { name: "Hosts" }).evaluate(el => el.scrollIntoView({ block: "start" }));
  await shot("41-hosts");
  await page.getByRole("button", { name: "Start a giveaway" }).first().click();
  await expect(page.getByRole("alertdialog")).toBeVisible();
  await page.getByRole("alertdialog").locator("button.dash-day").click();
  await expect(page.locator(".dash-cal")).toBeVisible();
  await shot("42-calendar");
});

test("tables that scroll sideways on a phone, kit 1 and 2's included", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const shot = shooter(page, "en", 390);
  for (const [name, path] of [["50-leaderboard", "/bots/bot_mochi/dashboard?mock=seeded&fast"], ["51-columns", "/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=fixtures&page=columns"],
    ["52-list-controls", "/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=fixtures&page=list-controls"], ["53-window", "/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=fixtures&page=window"]] as const) {
    await page.goto(path);
    await expect(page.locator("table").first()).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.locator(".dash-table-wrap").first().scrollIntoViewIfNeeded();
    await shot(name);
    const wrap = page.locator(".dash-table-wrap").first();
    if (await wrap.evaluate(el => el.scrollWidth > el.clientWidth)) {
      await wrap.evaluate(el => { el.scrollLeft = 160; });
      await shot(`${name}-scrolled`);
    }
  }
});
