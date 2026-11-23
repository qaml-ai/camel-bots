import { expect, test } from "@playwright/test";

/** Settings → Voice: the voices, Play for each (mock mode plays a chime), and picking one saves it. */

/** A quiet WAV file `seconds` long (8 kHz, 8-bit, one channel). */
function silence(seconds: number): Buffer {
  const samples = 8000 * seconds;
  const file = Buffer.alloc(44 + samples, 128);
  file.write("RIFF", 0);
  file.writeUInt32LE(36 + samples, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(8000, 24);
  file.writeUInt32LE(8000, 28);
  file.writeUInt16LE(1, 32);
  file.writeUInt16LE(8, 34);
  file.write("data", 36);
  file.writeUInt32LE(samples, 40);
  return file;
}

test("Settings → Voice: play a voice, stop it, pick another, and a line of its own", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  const voices = panel.getByRole("radiogroup", { name: /voice$/ });
  // One for each of OpenAI's 10 realtime voices, in order; River and Daniel (they sound as Rachel and George) aren't offered.
  const names = ["Rachel", "Aria", "Laura", "Alice", "Lily", "Roger", "Will", "Brian", "George", "Charlie"];
  await expect(voices.getByRole("radio")).toHaveCount(names.length);
  await expect(voices.locator("label")).toHaveText(names.map((name) => new RegExp(`^${name}`)));
  // The default until one is picked.
  await expect(voices.getByRole("radio", { name: /Rachel/ })).toBeChecked();
  await expect(panel.getByText("How mochi sounds in voice calls. Press play to hear a voice, and pick one to use it.")).toBeVisible();

  // Play says it plays (Stop), and Stop stops it.
  await panel.getByRole("button", { name: "Play George" }).click();
  const stop = panel.getByRole("button", { name: "Stop George" });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(panel.getByRole("button", { name: "Play George" })).toBeVisible();

  // Arrowing through voices moves the pick at once and saves only where it stops: one save, said once.
  await page.evaluate(() => {
    const api = (window as unknown as { api: { updateBot: (...args: unknown[]) => Promise<unknown> } }).api;
    const real = api.updateBot.bind(api);
    (window as unknown as { voiceSaves: number }).voiceSaves = 0;
    api.updateBot = (...args) => { (window as unknown as { voiceSaves: number }).voiceSaves++; return real(...args); };
  });
  await voices.getByRole("radio", { name: /Rachel/ }).focus();
  for (let step = 0; step < 8; step++) await page.keyboard.press("ArrowDown");
  await expect(voices.getByRole("radio", { name: /George/ })).toBeChecked();
  await expect(voices.getByRole("radio", { name: /George/ })).toBeFocused();
  await expect(page.getByText("mochi speaks as George now")).toBeVisible();
  await expect(voices.getByRole("radio", { name: /Rachel/ })).not.toBeChecked();
  const saved = await page.evaluate(async () => (await (window as unknown as { api: { bot: (id: string) => Promise<{ voice: string | null }> } }).api.bot("bot_mochi")).voice);
  expect(saved).toBe("george");
  expect(await page.evaluate(() => (window as unknown as { voiceSaves: number }).voiceSaves)).toBe(1);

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

test("Settings → Voice: one save at a time, the newest pick after it, so a slow or failed save never puts back an older one; back on its voice sends nothing", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  const voices = panel.getByRole("radiogroup", { name: /voice$/ });
  // Every save is counted, and the first takes a second and a half and then fails.
  await page.evaluate(() => {
    const w = window as unknown as { api: { updateBot: (...args: unknown[]) => Promise<unknown> }; voiceSaves: unknown[] };
    const real = w.api.updateBot.bind(w.api);
    w.voiceSaves = [];
    w.api.updateBot = async (...args) => {
      w.voiceSaves.push((args[1] as { voice?: unknown }).voice);
      if (w.voiceSaves.length > 1) return real(...args);
      await new Promise((done) => setTimeout(done, 1500));
      throw new Error("The network went away.");
    };
  });
  const saves = () => page.evaluate(() => (window as unknown as { voiceSaves: unknown[] }).voiceSaves);
  const radio = (name: string) => voices.getByRole("radio", { name: new RegExp(name) });

  // Away from the voice it has and back: nothing is sent.
  await radio("Rachel").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(800);
  expect(await saves()).toEqual([]);
  await expect(radio("Rachel")).toBeChecked();

  // Aria's save goes; Laura, picked while it is on its way, waits for it, and the dot is on Laura meanwhile.
  await page.keyboard.press("ArrowDown");
  await expect.poll(saves).toEqual(["aria"]);
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(600);
  expect(await saves()).toEqual(["aria"]);
  await expect(radio("Laura")).toBeChecked();
  // Aria's fails: Laura's goes after it, and stays.
  await expect(page.getByText("The network went away.")).toBeVisible();
  await expect.poll(saves).toEqual(["aria", "laura"]);
  await expect(page.getByText("mochi speaks as Laura now")).toBeVisible();
  await expect(radio("Laura")).toBeChecked();
  const saved = await page.evaluate(async () => (await (window as unknown as { api: { bot: (id: string) => Promise<{ voice: string | null }> } }).api.bot("bot_mochi")).voice);
  expect(saved).toBe("laura");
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
  await expect(panel.getByRole("radiogroup", { name: /voice$/ })).toHaveCount(0);
  // Its sample plays from its link with the app's own button, never the browser's player; Stop stops it.
  await expect(panel.locator("audio")).toHaveCount(0);
  await page.route("https://example.com/cat.mp3", (route) => route.fulfill({ contentType: "audio/wav", body: silence(3) }));
  const preview = panel.getByRole("button", { name: "Preview Cartoon Cat" });
  await preview.screenshot({ path: "/tmp/voice-character-settings.png" });
  await preview.click();
  const stop = panel.getByRole("button", { name: "Stop Cartoon Cat" });
  await expect(stop).toHaveAttribute("aria-pressed", "true");
  await stop.click();
  await expect(preview).toHaveAttribute("aria-pressed", "false");
});
