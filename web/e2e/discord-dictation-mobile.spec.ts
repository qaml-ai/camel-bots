import { expect, test } from "@playwright/test";

/** The microphone in "What should your bot do?" on a phone. */

test.use({ viewport: { width: 375, height: 812 }, launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] }, permissions: ["microphone"] });

test("phone: a tap to start and a tap to stop, inside the box, its tap area 44 px", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  const box = page.getByRole("textbox", { name: "What should your bot do?" });
  const mic = page.getByRole("button", { name: "Speak instead of typing" });
  const frame = (await box.locator("xpath=..").boundingBox())!;
  const button = (await mic.boundingBox())!;
  expect(button.x + button.width).toBeLessThanOrEqual(frame.x + frame.width);
  expect(button.y + button.height).toBeLessThanOrEqual(frame.y + frame.height);
  expect(button.height).toBe(36);
  expect(await mic.evaluate((element) => Number.parseFloat(getComputedStyle(element, "::before").height))).toBe(44);
  await mic.tap();
  await page.getByRole("button", { name: "Stop recording" }).tap();
  await expect(box).toHaveValue("Welcome new members and give them a role.");
});
