import { expect, test, type Page } from "@playwright/test";

/** A layout message (Discord's Components V2) in the test channel: drawn as Discord draws it, and its components work. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });

test("a layout shows its container, section, thumbnail, gallery, spoiler and separators, and its button and select answer", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  // camel-builder adds penny's /rules, a layout, and tries it in the test channel.
  await message(page).fill("@penny add the rules");
  await message(page).press("Enter");
  const channel = panel(page, "penny");
  const replies = channel.getByRole("article", { name: "camel" });
  await expect(channel).toContainText("used /penny rules");
  await expect(replies).toHaveCount(1);
  const rules = replies.first();
  const container = rules.locator("[data-layout=container]");
  await expect(container).toBeVisible();
  // The accent bar is the container's color.
  expect(await container.evaluate((element) => getComputedStyle(element).borderLeftColor)).toBe("rgb(87, 242, 135)");
  await expect(container.getByText("House rules")).toBeVisible();
  await expect(container.getByText("2. No spam")).toBeVisible();
  await expect(container.locator("[data-layout=section] img")).toHaveAttribute("alt", "Rules");
  await expect(container.locator("[data-layout=gallery] img")).toHaveCount(2);
  await expect(container.locator("hr")).toHaveCount(1);
  await expect(rules.getByText("Questions? Ask a moderator.")).toHaveClass(/text-xs/);
  // A spoiler stays blurred until clicked.
  const spoiler = container.getByRole("button", { name: "Spoiler: show it" });
  await expect(spoiler).toBeVisible();
  await spoiler.click();
  await expect(spoiler).toHaveCount(0);
  await expect(container.getByRole("img", { name: "Book club" })).toBeVisible();

  // A button in the container runs the bot's interaction, and its answer is a layout too.
  await container.getByRole("button", { name: "I agree" }).click();
  await expect(replies).toHaveCount(2);
  await expect(channel).toContainText("clicked “I agree”");
  await expect(replies.last()).toContainText("Thanks for agreeing to the rules!");
  await expect(replies.last()).toContainText("Only you can see this");

  // So does its select, with the values picked.
  await container.getByRole("combobox").click();
  await page.getByRole("option", { name: "Reader" }).click();
  await expect(replies).toHaveCount(3);
  await expect(replies.last()).toContainText("You picked reader.");
});
