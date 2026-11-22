import { expect, test, type Page } from "@playwright/test";

/**
 * The phone sheet (components/discord/sheet.tsx) on the controls mock page: what a list opened as Discord mobile's sheet
 * says and does beyond the drop-down. The page's samples are in pages/mock-controls.tsx.
 */

test.use({ viewport: { width: 390, height: 844 } });

const sheet = (page: Page) => page.locator("[data-sheet]");
const search = (page: Page) => sheet(page).getByRole("combobox", { name: "Search" });
/** Opens a field's sheet with a finger. */
async function open(page: Page, name: string) {
  await page.getByRole("combobox", { name, exact: true }).tap();
  await expect(sheet(page)).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.goto("/mock-discord/controls");
  await expect(page.getByRole("combobox", { name: "Tone", exact: true })).toBeVisible();
});

test("a free time zone: Done turns half-typed words into their first match, keeps a full zone, and Escape puts back", async ({ page }) => {
  const zone = page.getByRole("combobox", { name: "Time zone", exact: true });
  await open(page, "Time zone");
  await sheet(page).getByRole("button", { name: "Clear search" }).tap();
  await search(page).tap();
  await page.keyboard.type("tok");
  await expect(sheet(page).getByRole("option")).toHaveText([/^Asia\/Tokyo/]);
  // Typed after a finger opened it: no line looks pressed.
  await expect(sheet(page).locator("[role=option][data-active]")).toHaveCount(0);
  await sheet(page).getByRole("button", { name: "Done" }).tap();
  await expect(sheet(page)).toHaveCount(0);
  await expect(zone).toHaveValue("Asia/Tokyo");

  // A zone typed in full that the list hasn't matches nothing, and stays.
  await open(page, "Time zone");
  await search(page).fill("Asia/Kathmandu");
  await sheet(page).getByRole("button", { name: "Done" }).tap();
  await expect(zone).toHaveValue("Asia/Kathmandu");

  // Escape puts back what it held, matches or not.
  await open(page, "Time zone");
  await search(page).fill("lond");
  await page.keyboard.press("Escape");
  await expect(sheet(page)).toHaveCount(0);
  await expect(zone).toHaveValue("Asia/Kathmandu");
});

test("one pick: a ring on every other line; a long list has a search box; a limit is said under the title", async ({ page }) => {
  await open(page, "Tone");
  await expect(search(page)).toHaveCount(0);
  const lines = sheet(page).getByRole("option");
  await expect(lines).toHaveCount(3);
  await expect(sheet(page).locator("[role=option][aria-selected=false] > span.rounded-full")).toHaveCount(2);
  await expect(sheet(page).locator("[role=option][aria-selected=true] svg.dc-tick")).toHaveCount(1);
  await page.keyboard.press("Escape");

  // 30 rooms: a search box, which narrows the list and says when nothing matches; Enter picks the first match.
  await open(page, "Room (a long list)");
  await search(page).tap();
  await page.keyboard.type("night-2");
  await expect(lines).toHaveCount(10);
  await page.keyboard.type("x");
  await expect(lines).toHaveCount(0);
  await expect(sheet(page).getByRole("status")).toHaveText("Nothing matches.");
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Room (a long list)", exact: true })).toHaveText("#game-night-20");
  // Opened again, its search starts empty.
  await open(page, "Room (a long list)");
  await expect(search(page)).toHaveValue("");
  await expect(lines).toHaveCount(30);
  await page.keyboard.press("Escape");

  // Several, at most 2: the sheet says so, so the greyed lines have a reason.
  await open(page, "Up to 2, both taken");
  await expect(page.getByRole("dialog", { name: "Up to 2, both taken" })).toHaveAccessibleDescription("Up to 2.");
  await expect(sheet(page).getByRole("option", { name: "Reader" })).toHaveAttribute("aria-disabled", "true");
});
