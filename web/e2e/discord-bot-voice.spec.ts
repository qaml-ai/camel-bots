import { expect, test } from "@playwright/test";

/** Settings → Voice: the voices, Play for each (mock mode plays a chime), and picking one saves it. */

test("Settings → Voice: play a voice, stop it, pick another, and a line of its own", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  const voices = panel.getByRole("radiogroup", { name: /voice$/ });
  // One for each of OpenAI's 10 realtime voices, in order; River and Daniel (they sound as Rachel and George) aren't offered.
  const names = ["Rachel", "Aria", "Laura", "Alice", "Lily", "Roger", "Will", "Brian", "George", "Charlie"];
  await expect(voices.getByRole("radio")).toHaveCount(names.length);
  await expect(voices.getByRole("radio")).toContainText(names);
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


test("Settings shows the released character provider, name and library preview", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.evaluate(() => {
    const state = JSON.parse(sessionStorage.getItem("camel-bots:mock")!);
    const mochi = state.bots.find((entry: { bot: { id: string } }) => entry.bot.id === "bot_mochi");
    mochi.bot.voiceCharacter = { provider: "elevenlabs", id: "cat-library-id", name: "Cartoon Cat", previewUrl: "https://example.com/cat.mp3" };
    sessionStorage.setItem("camel-bots:mock", JSON.stringify(state));
  });
  await page.goto("/bots/bot_mochi");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByText("elevenlabs · Cartoon Cat")).toBeVisible();
  await expect(panel.getByLabel("Preview Cartoon Cat")).toHaveAttribute("src", "https://example.com/cat.mp3");
  await expect(panel.getByLabel("Preview Cartoon Cat")).toHaveAttribute("controls", "");
  await expect(panel.getByRole("radiogroup", { name: /voice$/ })).toHaveCount(0);
  await panel.getByLabel("Preview Cartoon Cat").locator("..").screenshot({ path: "/tmp/voice-character-settings.png" });
});
