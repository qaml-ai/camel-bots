import { expect, test } from "@playwright/test";

/** Settings → Voice: the voices, Play for each (mock mode plays a chime), and picking one saves it. */

test("Settings → Voice: play a voice, stop it, pick another, and a line of its own", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  const voices = panel.getByRole("radiogroup", { name: /voice$/ });
  await expect(voices.getByRole("radio")).toHaveCount(12);
  // The default until one is picked.
  await expect(voices.getByRole("radio", { name: /Rachel/ })).toHaveAttribute("aria-checked", "true");
  await expect(panel.getByText(/How it sounds when it talks in voice calls: Rachel, calm and clear/)).toBeVisible();

  // Play says it plays (Stop), and Stop stops it.
  await panel.getByRole("button", { name: "Play George" }).click();
  const stop = panel.getByRole("button", { name: "Stop George" });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(panel.getByRole("button", { name: "Play George" })).toBeVisible();

  // Picking one saves it: checked, said, and the hint names it.
  await voices.getByRole("radio", { name: /George/ }).click();
  await expect(page.getByText("mochi speaks as George now")).toBeVisible();
  await expect(voices.getByRole("radio", { name: /George/ })).toHaveAttribute("aria-checked", "true");
  await expect(voices.getByRole("radio", { name: /Rachel/ })).toHaveAttribute("aria-checked", "false");
  await expect(panel.getByText(/talks in voice calls: George, warm, a narrator/)).toBeVisible();

  // The line it says: 120 characters at most, its count shown near the end.
  const line = page.getByRole("tabpanel").getByLabel("What the preview says (optional)");
  await expect(line).toHaveAttribute("placeholder", "Hi, I'm mochi. This is how I sound in a voice call.");
  await line.fill("x".repeat(130));
  await expect(line).toHaveValue("x".repeat(120));
  await expect(page.getByRole("tabpanel").getByText("120/120")).toBeVisible();
  if (process.env.VOICE_SHOT) {
    await line.fill("Roll for initiative, adventurers!");
    await voices.locator("xpath=..").screenshot({ path: process.env.VOICE_SHOT });
  }
});
