import { expect, test, type Page } from "@playwright/test";

/**
 * The test channel's own players (src/pages/bot/preview/media-player.tsx), never the browser's: a voice message, an
 * audio file and a video. `?mockMedia` has the bot answer a mention with all three (mock/media.ts).
 */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });

async function mediaReplies(page: Page, mode = "") {
  await page.goto(`/?mock=seeded&fast&mockMedia${mode}`);
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  const box = channel.getByRole("combobox", { name: "Message #try-mochi" });
  await box.fill("@camelbot what's new?");
  await box.press("Enter");
  const voice = channel.getByRole("group", { name: "Voice message" });
  await expect(voice).toBeVisible();
  return { channel, voice, song: channel.getByRole("group", { name: "camel-theme.wav" }), clip: channel.getByRole("group", { name: "clip-of-the-week.webm" }) };
}

test("a voice message, a song and a video play in Discord's players, by mouse and by keyboard", async ({ page }) => {
  const { channel, voice, song, clip } = await mediaReplies(page);
  await expect(channel.locator("audio[controls], video[controls]")).toHaveCount(0);

  // The voice message: its length from the message, play and pause, the speed, and its waveform from the keyboard.
  await expect(voice).toContainText("0:06");
  await voice.getByRole("button", { name: "Play", exact: true }).click();
  await voice.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(voice.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await voice.getByRole("button", { name: "Playback speed 1×" }).click();
  await expect(voice.getByRole("button", { name: "Playback speed 1.5×" })).toBeVisible();
  const wave = voice.getByRole("slider", { name: "Seek" });
  await wave.focus();
  await page.keyboard.press("Space");
  await expect(voice.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await page.keyboard.press("Space");
  await expect(voice.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  const before = Number(await wave.getAttribute("aria-valuenow"));
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => Number(await wave.getAttribute("aria-valuenow"))).toBeGreaterThan(before);

  // The song: its length once the file gives it, a seek bar and the volume.
  await expect(song).toContainText("0:00/0:24");
  await expect(song.getByRole("link", { name: "Download camel-theme.wav" })).toHaveAttribute("download", "camel-theme.wav");
  await song.getByRole("button", { name: "Mute", exact: true }).click();
  await expect(song.getByRole("button", { name: "Unmute", exact: true })).toBeVisible();
  await song.getByRole("button", { name: "Play", exact: true }).click();
  await expect(song.getByRole("button", { name: "Pause", exact: true })).toBeVisible();

  // The video: one plays at a time, so starting it pauses the song; Enter on its big play button starts it and the
  // bar's pause button takes the focus.
  await clip.getByRole("button", { name: "Play", exact: true }).press("Enter");
  await expect(clip.getByRole("button", { name: "Pause", exact: true })).toBeFocused();
  await expect(song.getByRole("button", { name: "Play", exact: true })).toBeVisible();
  await expect(clip.getByRole("slider", { name: "Seek" })).toBeVisible();
  await expect(clip.getByRole("button", { name: "Full screen" })).toBeVisible();
});

test("files that can't be played say so, in plain words", async ({ page }) => {
  const { voice, song, clip } = await mediaReplies(page, "=fail");
  await expect(song).toContainText("This file can't be played here.");
  await expect(clip).toContainText("This video can't be played.");
  // The download stays.
  await expect(clip.getByRole("link", { name: "Download clip-of-the-week.webm" })).toBeAttached();
  // A voice message loads when it's played.
  await voice.getByRole("button", { name: "Play", exact: true }).click();
  await expect(voice).toContainText("This voice message can't be played.");
});
