import { expect, test } from "@playwright/test";

for (const [section, mode, pills] of [
  ["People who opened tickets", "under", 1],
  ["People who closed tickets", "beside", 2],
] as const) {
  test(`phone messages keep whole times and put their Tags ${mode} the head`, async ({ page }) => {
    await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=k5-board");
    const list = page.getByRole("region", { name: section }).locator("ul.is-msgs");
    const rows = list.locator(":scope > .dash-msg");
    await expect(rows).toHaveCount(2);
    await list.scrollIntoViewIfNeeded();
    await page.evaluate(() => document.fonts.ready);
    await expect(list).toHaveAttribute("data-tags", mode);
    await expect(list.locator(".dash-tag")).toHaveCount(pills);

    for (const row of await rows.all()) {
      const time = row.locator(".dash-stamp");
      await expect(time).toBeVisible();
      expect(await time.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const name = (await row.locator(".dash-msg-name").boundingBox())!;
      const go = (await row.locator(".dash-msg-go").boundingBox())!;
      const words = (await row.locator(".dash-msg-body > p").boundingBox())!;
      expect(go.y + go.height / 2).toBeGreaterThanOrEqual(name.y);
      expect(go.y + go.height / 2).toBeLessThanOrEqual(name.y + name.height);
      expect(words.x + words.width).toBeGreaterThan(go.x);
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      for (const pill of await row.locator(".dash-tag").all()) {
        expect(await pill.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        const tag = (await pill.boundingBox())!;
        if (mode === "under") {
          const stamp = (await time.boundingBox())!;
          expect(stamp.y).toBeGreaterThanOrEqual(name.y + name.height);
          expect(stamp.x).toBeCloseTo(name.x, 0);
          const detail = (await row.locator(".dash-msg-sub").boundingBox())!;
          expect(detail.y).toBeGreaterThanOrEqual(stamp.y + stamp.height);
          expect(tag.x).toBeGreaterThan(detail.x + detail.width);
          expect(Math.abs(tag.y + tag.height / 2 - (detail.y + detail.height / 2))).toBeLessThanOrEqual(3);
          const edge = await row.evaluate(el => el.getBoundingClientRect().left + el.clientLeft + el.clientWidth - parseFloat(getComputedStyle(el).paddingRight));
          expect(Math.abs(tag.x + tag.width - edge)).toBeLessThanOrEqual(2);
          const actions = (await row.locator(".dash-msg-acts").boundingBox())!;
          expect(actions.x + actions.width).toBeGreaterThan(go.x);
        } else {
          const stamp = (await time.boundingBox())!;
          expect(tag.x).toBeGreaterThan(stamp.x + stamp.width);
          expect(tag.y).toBeCloseTo(name.y, 0);
        }
      }
    }
    expect(await list.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

test("a list without detail lines moves its Tags as the card resizes", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=k5-board");
  const list = page.getByRole("region", { name: "People who closed tickets" }).locator("ul.is-msgs");
  await expect(list.locator(".dash-tag")).toHaveCount(2);
  await expect(list).toHaveAttribute("data-tags", "beside");
  await list.evaluate(el => { el.closest<HTMLElement>(".dash-card")!.style.width = "240px"; });
  await expect(list).toHaveAttribute("data-tags", "under");
  const row = list.locator(".dash-msg").first();
  const head = (await row.locator(".dash-msg-head").boundingBox())!;
  const tag = (await row.locator(".dash-tag").boundingBox())!;
  expect(tag.x).toBeCloseTo(head.x, 0);
  expect(tag.y).toBeCloseTo(head.y + head.height + 4, 0);
  await list.evaluate(el => { el.closest<HTMLElement>(".dash-card")!.style.removeProperty("width"); });
  await expect(list).toHaveAttribute("data-tags", "beside");
});

test("the live preview sits under the fields on a phone", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=k5-welcome");
  const form = page.locator(".dash-form.has-preview");
  await expect(form.locator(".dash-form-preview article")).toBeVisible();
  const fields = (await form.locator(".dash-form-fields").boundingBox())!;
  const preview = (await form.locator(".dash-form-preview").boundingBox())!;
  expect(preview.y).toBeGreaterThanOrEqual(fields.y + fields.height);
});
