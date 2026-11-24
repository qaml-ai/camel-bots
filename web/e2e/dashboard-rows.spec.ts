import { expect, test } from "@playwright/test";

test("wide ticket rows align their chevrons with the picture and keep one column for every row's words", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=k5-board");
  const list = page.getByRole("region", { name: "People who opened tickets" }).locator("ul.is-msgs");
  const rows = list.locator(":scope > .dash-msg");
  await expect(rows).toHaveCount(2);
  await list.scrollIntoViewIfNeeded();
  for (const row of await rows.all()) {
    const picture = (await row.locator(".dash-avatar").boundingBox())!;
    const go = (await row.locator(".dash-msg-go").boundingBox())!;
    expect(Math.abs(go.y + go.height / 2 - (picture.y + picture.height / 2))).toBeLessThanOrEqual(2);
  }
  const tagged = rows.filter({ has: page.locator(".dash-tag") });
  const untagged = rows.filter({ has: page.locator(".dash-msg-tag:empty") });
  const actions = (await tagged.locator(".dash-msg-acts").boundingBox())!;
  const first = (await tagged.getByRole("button", { name: "Reopen", exact: true }).boundingBox())!;
  const go = (await tagged.locator(".dash-msg-go").boundingBox())!;
  expect(go.x).toBeGreaterThan(actions.x + actions.width);
  expect(Math.abs(go.y + go.height / 2 - (first.y + first.height / 2))).toBeLessThanOrEqual(2);
  // A row that shows no Tag keeps its words in the same column as one that does, so the list's lines end evenly.
  const taggedBody = (await tagged.locator(".dash-msg-body").boundingBox())!;
  const untaggedBody = (await untagged.locator(".dash-msg-body").boundingBox())!;
  expect(Math.abs(untaggedBody.width - taggedBody.width)).toBeLessThanOrEqual(1);
});

test("the live preview moves beside the fields at 920px of form width and gets at least 520px", async ({ page }) => {
  await page.goto("/bots/bot_mochi/dashboard?mock=seeded&fast&mockPages=kit5&page=k5-welcome");
  const form = page.locator(".dash-form.has-preview");
  await expect(form.locator(".dash-form-preview article")).toBeVisible();
  for (const width of [919, 920]) {
    await form.evaluate((el, width) => { el.style.width = `${width}px`; }, width);
    await expect(form).toHaveAttribute("data-width", width === 919 ? "480 560 720" : "480 560 720 920");
    const fields = (await form.locator(".dash-form-fields").boundingBox())!;
    const preview = (await form.locator(".dash-form-preview").boundingBox())!;
    if (width === 919) {
      expect(preview.y).toBeGreaterThanOrEqual(fields.y + fields.height);
    } else {
      expect(preview.x).toBeGreaterThanOrEqual(fields.x + fields.width);
      expect(preview.y).toBeLessThan(fields.y + fields.height);
      expect(preview.width).toBeGreaterThanOrEqual(520);
    }
  }
});
