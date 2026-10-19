import { expect, test, type Page } from "@playwright/test";

/** A bot that listens in voice: its test channel opens voice channel Lounge, to say things in voice or start a live call. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });

test("voice channel Lounge: say something in voice, which its speech handler gets as a transcript, and a live call", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@penny ");
  const channel = panel(page, "penny");
  await channel.getByRole("button", { name: "Voice channel Lounge" }).click();
  const lounge = channel.getByRole("region", { name: "Voice channel Lounge" });
  await expect(lounge).toBeVisible();

  // Typed as said in voice: its speech handler writes in the voice chat; nothing is said aloud.
  await lounge.getByRole("textbox", { name: /What .+ says in voice/ }).fill("penny, what's up?");
  await lounge.getByRole("button", { name: "Say", exact: true }).click();
  await expect(channel.getByRole("article").last()).toContainText("Hi Rowan, you said: penny, what's up?");
  await expect(channel.getByText(/🔊 Said aloud/)).toHaveCount(0);
  await expect(lounge.getByText("Play a call")).toHaveCount(0);
  if (process.env.VOICE_SHOT) await page.screenshot({ path: process.env.VOICE_SHOT, fullPage: false });

  // A live call needs camelRun's browser calls, which mock mode doesn't have: it says so, and nothing else changes.
  await lounge.getByRole("button", { name: "Start a live call" }).click();
  await expect(lounge.getByText("Live voice tests aren't available yet: type what someone says")).toBeVisible();
  await expect(lounge.getByRole("button", { name: "Start a live call" })).toBeVisible();

  // Closed, the channel is as before.
  await lounge.getByRole("button", { name: "Close the voice channel" }).click();
  await expect(lounge).toHaveCount(0);
});

test("a bot that doesn't listen has no voice channel to try", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@mochi ");
  await expect(panel(page, "mochi").getByRole("button", { name: "Voice channel Lounge" })).toHaveCount(0);
});
