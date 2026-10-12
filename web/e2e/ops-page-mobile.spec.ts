import { expect, test } from "@playwright/test";

/** The team's dashboard on a phone: everything fits the width; wide tables scroll inside their cards, not the page. */

test.use({ viewport: { width: 375, height: 812 } });

test("phone: no sideways page scroll, charts and tables fit, the narrow columns hide", async ({ page }) => {
  await page.goto("/ops?mock=seeded&fast&mockOps=team");
  const bots = page.getByRole("table", { name: "Bots" });
  await expect(bots.getByRole("row").nth(1)).toBeVisible();
  await page.getByRole("region", { name: "Sign-ups by day" }).getByRole("button", { name: "90 days" }).click();
  await expect(page.getByRole("img", { name: /in 90 days$/ })).toBeVisible();
  // The activity card's switch and four ranges wrap under its title.
  await page.getByRole("region", { name: "Bot activity" }).getByText("Show events bots saw but didn't act on").click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  for (const name of [/sign-ups per day/, /use per hour/]) {
    const box = (await page.getByRole("img", { name }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(375);
  }
  await expect(bots.getByRole("columnheader", { name: "Runs on" })).toBeHidden();
  await expect(page.getByRole("table", { name: "Accounts" }).getByRole("columnheader", { name: "Own Discord apps" })).toBeHidden();
});
