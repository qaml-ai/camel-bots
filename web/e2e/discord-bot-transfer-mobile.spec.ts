import { expect, test } from "@playwright/test";

/**
 * Transferring a bot's ownership on a phone (pages/discord/bot/transfer.tsx): the long steps are the whole screen,
 * their buttons stacked at full width with the one that acts on top, and the footer stays above the keyboard; the
 * short ones (sent, refused, ended) are a card in the middle, as the app's confirms.
 */

test("the owner's dialog: the whole screen, the red button on top, the footer above the keyboard", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi&tab=editors");
  await page.getByRole("tabpanel").getByRole("button", { name: "Transfer ownership" }).click();
  const dialog = page.getByRole("dialog", { name: "Transfer ownership" });
  // Once it has zoomed in.
  await expect.poll(() => dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  const send = dialog.getByRole("button", { name: "Send transfer" });
  const cancel = dialog.getByRole("button", { name: "Cancel" });
  const [sendBox, cancelBox] = [await send.boundingBox(), await cancel.boundingBox()];
  expect(sendBox!.width).toBeGreaterThan(350);
  expect(sendBox!.height).toBe(44);
  expect(sendBox!.y).toBeLessThan(cancelBox!.y);
  // The keyboard takes the bottom of the screen: what's left holds the whole dialog, its footer last.
  await dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).focus();
  await page.setViewportSize({ width: 390, height: 480 });
  await expect.poll(async () => (await cancel.boundingBox())!.y + 44).toBeLessThanOrEqual(480);
  await expect(dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" })).toBeInViewport();
});

test("the review: the whole screen, Accept on top of Decline", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockTransfer=incoming");
  await page.getByRole("button", { name: "Review" }).click();
  const dialog = page.getByRole("dialog");
  await expect.poll(() => dialog.boundingBox()).toMatchObject({ x: 0, y: 0, width: 390, height: 844 });
  const [accept, decline] = [await dialog.getByRole("button", { name: "Accept" }).boundingBox(), await dialog.getByRole("button", { name: "Decline" }).boundingBox()];
  expect(accept!.y).toBeLessThan(decline!.y);
  expect(accept!.width).toBeGreaterThan(350);
});

test("a short step is a card in the middle, its buttons stacked at full width", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&mockShared=bot_mochi&tab=editors");
  await page.getByRole("tabpanel").getByRole("button", { name: "Transfer ownership" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "Type sam_rolls to give mochi to Sam" }).fill("sam_rolls");
  await dialog.getByRole("button", { name: "Send transfer" }).click();
  const sent = page.getByRole("dialog", { name: "Transfer sent" });
  await expect.poll(async () => (await sent.boundingBox())?.x).toBe(16);
  const box = (await sent.boundingBox())!;
  expect(box.width).toBe(358);
  expect(Math.abs(box.y + box.height / 2 - 422)).toBeLessThan(2);
  const [done, cancel] = [await sent.getByRole("button", { name: "Done" }).boundingBox(), await sent.getByRole("button", { name: "Cancel transfer" }).boundingBox()];
  expect(done!.y).toBeLessThan(cancel!.y);
  expect(done!.width).toBeGreaterThan(300);
});
