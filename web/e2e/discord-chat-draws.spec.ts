import { expect, test, type Page } from "@playwright/test";

/**
 * camel-builder draws a bot's picture (draw_picture) and sets it: the step while it draws, the image in its message,
 * and, for a bot on its own app, the card that sets it (set_app_pictures), with the picture it would set. DRAW_SHOTS
 * names a folder to keep screenshots of each in.
 */

const box = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const shot = async (page: Page, name: string) => {
  if (process.env.DRAW_SHOTS) await page.screenshot({ path: `${process.env.DRAW_SHOTS}/${name}.png`, animations: "disabled" });
};

test("a picture drawn for a bot on its own app: Drawing an image while it draws, the image in its message, and a card to set it", async ({ page }) => {
  // Not fast: the drawing takes a moment, as it does.
  await page.goto("/?mock=apps");
  // Once the conversation so far is in.
  await expect(page.getByText("is ready to try. It has /welcome").first()).toBeVisible();
  await box(page).fill("@juniper draw it a picture");
  await box(page).press("Enter");

  await expect(page.getByText("Drawing an image…")).toBeVisible({ timeout: 10_000 });
  await shot(page, "01-step-drawing");

  const drawn = page.getByRole("article", { name: "camel-builder" }).getByRole("img", { name: "Image from camel-builder" });
  await expect(drawn).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Drew an image", { exact: true })).toBeVisible();
  const card = page.getByText("Change juniper's picture in Discord?", { exact: true });
  await expect(card).toBeVisible();
  await expect(page.getByText("Everyone sees the change on Discord, in every server juniper is in.", { exact: true })).toBeVisible();
  // The card shows the picture it would set, and its buttons.
  await expect(page.getByRole("button", { name: "Not now" }).last()).toBeVisible();
  await expect(page.getByRole("img", { name: "Its new picture" })).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await shot(page, "02-drawn-image-and-card");

  await page.getByRole("button", { name: "Change it" }).click();
  await expect(page.getByText("You changed juniper's picture", { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Done: @juniper has its new picture in Discord.")).toBeVisible();
  await shot(page, "03-picture-changed");

  // Read again (the page opened again, the mock's state kept): the image is still in its message, its card settled. The
  // mock keeps the turn once it ends, just after its last words show: wait for that.
  await expect(page.locator("[data-chat-status]")).toHaveAttribute("data-chat-status", "ready");
  await page.goto("/");
  await expect(drawn).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("You changed juniper's picture", { exact: true })).toBeVisible();

  // Its link stops loading, and so does a new one (a server's trouble, say): it didn't load, and can be tried again.
  const saved = await page.evaluate(() => window.sessionStorage.getItem("camel-bots:mock")!);
  await page.route("https://flaky.example/**", (route) => route.abort());
  await page.evaluate((raw) => window.sessionStorage.setItem("camel-bots:mock", raw.replace(/"url":"data:image\/svg\+xml,[^"]*"/g, '"url":"https://flaky.example/juniper-picture.jpg"')), saved);
  await page.goto("/");
  const failed = page.getByText("The image didn't load.");
  await expect(failed).toBeVisible({ timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await failed.scrollIntoViewIfNeeded();
  await shot(page, "06-image-didnt-load");

  // Its file gone (the chat's route answers 404 for it): the message says so, and what to do.
  await page.evaluate((raw) => window.sessionStorage.setItem("camel-bots:mock", raw.replace(/"url":"data:image\/svg\+xml,[^"]*"/g, '"url":""')), saved);
  await page.goto("/");
  const gone = page.getByText("This image isn't available any more. Ask camel-builder to draw a new one.", { exact: true });
  await expect(gone).toBeVisible({ timeout: 10_000 });
  await gone.scrollIntoViewIfNeeded();
  await shot(page, "05-image-gone");
});

test("a picture drawn for a bot on Camel's app shows in the chat the same way", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await expect(page.getByText("is ready to try. It has /welcome")).toBeVisible();
  await box(page).fill("@mochi draw it a banner");
  await box(page).press("Enter");
  await expect(page.getByRole("article", { name: "camel-builder" }).getByRole("img", { name: "Image from camel-builder" })).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Drew an image", { exact: true })).toBeVisible();
  await shot(page, "04-drawn-banner-camel-app");
});
