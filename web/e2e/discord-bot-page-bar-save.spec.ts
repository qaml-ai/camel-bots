import { expect, type Locator, type Page, test } from "@playwright/test";

/**
 * The unsaved changes bar leaves out its "Save changes" while the own Save of every changed Form is on screen, and
 * keeps it when one is scrolled away (kit 5). Shots (SHOTS=1, SHOT_PREFIX=before|after, SHOTS_DIR) take the four states.
 */
const url = (id: string) => `/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=${id.startsWith("k5") ? "kit5" : "kit4-forms"}&page=${id}&lang=en`;
const DIR = process.env.SHOTS_DIR ?? "/private/tmp/claude-501/bots-web-shots";

async function open(page: Page, id: string) {
  await page.goto(url(id));
  await expect(page.locator(".dash-form").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
}

/** Scrolls whatever scrolls around `at` so it sits at `where` of the page area (nearest scrollable ancestor). */
const scrollTo = (at: Locator, where: "centre" | "away") => at.evaluate((el, mode) => {
  let box: HTMLElement | null = el.parentElement;
  while (box && !(box.scrollHeight > box.clientHeight + 1 && /(auto|scroll)/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
  const scroller = box ?? document.scrollingElement as HTMLElement;
  const visible = () => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight - 120; };
  if (mode === "centre") { el.scrollIntoView({ block: "center" }); return; }
  scroller.scrollTop = 0;
  if (visible()) scroller.scrollTop = scroller.scrollHeight;
}, where);

const save = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const barSave = (page: Page) => page.locator(".dash-save-box").getByRole("button", { name: "Save changes" });

test("the bar's Save changes hides while the Form's own Save is on screen, and comes back when it is scrolled away", async ({ page }) => {
  // A short window, so the form's Save can be scrolled out of it.
  await page.setViewportSize({ width: 1440, height: 520 });
  await open(page, "k4-welcome");
  await page.getByLabel("Message", { exact: true }).fill("Hey {user}, welcome to **{server}**!");
  const bar = page.locator(".dash-save-box");
  await expect(bar).toBeVisible();
  const own = save(page, "Save");
  await scrollTo(own, "centre");
  await expect(own).toBeInViewport({ ratio: 1 });
  await expect(barSave(page)).toBeHidden();
  // The bar keeps its words and Reset, and its height.
  await expect(bar).toContainText("nsaved changes");
  await expect(bar.getByRole("button", { name: "Reset" })).toBeVisible();
  const high = (await bar.boundingBox())!.height;
  await scrollTo(own, "away");
  await expect(own).not.toBeInViewport();
  await expect(barSave(page)).toBeVisible();
  expect((await bar.boundingBox())!.height).toBe(high);
  await barSave(page).click();
  await expect(bar).toHaveCount(0);
});

const SHOTS = process.env.SHOTS ? process.env.SHOT_PREFIX ?? "after" : null;
test("shots: one and two changed Forms, their Saves on screen and scrolled away", async ({ page }) => {
  test.skip(!SHOTS, "set SHOTS=1 to take screenshots");
  test.setTimeout(240_000);
  const width = Number(process.env.SHOT_W ?? 1440);
  await page.setViewportSize({ width, height: width < 600 ? 844 : 700 });
  const shot = async (n: string, name: string) => { await page.waitForTimeout(250); await page.screenshot({ path: `${DIR}/${SHOTS}-${n}-${name}-${width}.png`, animations: "disabled" }); };
  // 1: one Form changed, its Save visible.
  await open(page, "k4-welcome");
  await page.getByLabel("Message", { exact: true }).fill("Hey {user}, welcome to **{server}**!");
  await scrollTo(save(page, "Save"), "centre");
  await shot("1", "one-form-save-visible");
  // 5: leaving with the change unsaved: the press is held back and the bar turns red.
  await page.getByRole("button", { name: /^(Admins only )?Support/ }).or(page.getByRole("tab", { name: /^(Admins only )?Support/ })).first().click();
  await expect(page.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
  await shot("5", "held");
  await page.waitForTimeout(1600);
  // 4: the same, its Save scrolled away.
  await scrollTo(save(page, "Save"), "away");
  await shot("4", "one-form-save-away");
  // 6: the bar's Save has the keyboard focus, and the Form's Save comes back into view: the bar's stays.
  await barSave(page).focus();
  await scrollTo(save(page, "Save"), "centre");
  await expect(barSave(page)).toBeVisible();
  await shot("6", "focus");

  // 2: two Forms changed (the card's message and the goodbye's words), both Saves on screen.
  await open(page, "k5-card");
  const own = (at: number) => page.locator(".dash-form").nth(at).locator('button[type="submit"]');
  await page.locator(".dash-form").nth(0).locator("textarea").first().fill("Welcome {user}, grab a seat!");
  await page.locator(".dash-form").nth(1).locator("input[type=text], input:not([type])").first().fill("See you soon!");
  await expect(page.locator(".dash-save-box").first()).toBeVisible();
  await scrollTo(own(0), "centre");
  await own(1).scrollIntoViewIfNeeded();
  await shot("2", "two-forms-saves-visible");

  // 3: the same, scrolled so one of the two Saves is out of view.
  await scrollTo(own(1), "away");
  await shot("3", "two-forms-one-save-away");

  // 7: both bars named, the page scrolled to the end.
  await scrollTo(own(1), "centre");
  await expect(page.locator(".dash-save-box")).toHaveCount(2);
  await shot("7", "two-bars-named");
});
