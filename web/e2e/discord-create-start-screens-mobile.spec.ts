import { expect, test } from "@playwright/test";

/** Start screens (web/src/lib/start-screens.ts) on a phone: the add-ons' groups wrap as whole chips, nothing sideways. */

test.use({ viewport: { width: 390, height: 844 } });

test("phone: moderation's add-on groups wrap as whole chips, with no sideways scroll", async ({ page }) => {
  await page.goto("/new?for=moderation&add=embeds,purge&mock=seeded&fast");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("What should your moderation bot do?");
  const chips = page.getByRole("group", { name: "Add a line:" }).getByRole("button");
  await expect(chips).toHaveCount(6);
  for (const chip of await chips.all()) {
    const box = (await chip.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(16 - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(390 - 16 + 1);
    // One line each: its words (not its invisible tap strip) fit inside the chip, so a label that wrapped would fail.
    const fits = await chip.evaluate((element) => {
      const words = document.createRange();
      words.selectNodeContents(element);
      const inner = words.getBoundingClientRect(), outer = element.getBoundingClientRect();
      return inner.top >= outer.top && inner.bottom <= outer.bottom && inner.left >= outer.left && inner.right <= outer.right;
    });
    expect(fits).toBe(true);
  }
  expect(
    await page.evaluate(() => {
      const column = document.querySelector("main footer")?.parentElement;
      return document.documentElement.scrollWidth <= window.innerWidth && (!column || column.scrollWidth <= column.clientWidth);
    }),
  ).toBe(true);
  await page.getByRole("button", { name: "Stop mass channel deletes" }).tap();
  await expect(page.getByRole("button", { name: "Stop mass channel deletes" })).toHaveAttribute("aria-pressed", "true");
});
