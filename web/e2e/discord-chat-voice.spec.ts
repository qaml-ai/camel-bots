import { expect, test, type Page } from "@playwright/test";

/** A bot that listens in voice: its test channel opens voice channel Lounge, to say things in voice and play a call. */

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });

test("voice channel Lounge: say something in voice, and play a call with its timeline", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@penny ");
  const channel = panel(page, "penny");
  await channel.getByRole("button", { name: "Voice channel Lounge" }).click();
  const lounge = channel.getByRole("region", { name: "Voice channel Lounge" });
  await expect(lounge).toBeVisible();

  // Typed as said in voice: it names the bot, so the bot answers aloud (and in the voice chat).
  await lounge.getByRole("textbox", { name: /What .+ says in voice/ }).fill("penny, what's up?");
  await lounge.getByRole("button", { name: "Say", exact: true }).click();
  await expect(channel.getByRole("article").last()).toContainText("Hi Rowan, you said: penny, what's up?");
  await expect(channel.getByText(/🔊 Said aloud in voice channel Lounge/)).toBeVisible();

  // A call: the first line names it, Alex's doesn't (and isn't a follow-up of Alex's own).
  await lounge.getByText("Play a call").click();
  await lounge.getByRole("textbox", { name: "Line 1: what they say" }).fill("penny, what time is it?");
  await lounge.getByRole("textbox", { name: "Line 2: what they say" }).fill("and tomorrow?");
  await lounge.getByRole("button", { name: "Play the call" }).click();
  const timeline = lounge.getByRole("list", { name: "The call's timeline" });
  await expect(lounge.getByText("2 lines: 1 addressed to the bot, 1 answered aloud")).toBeVisible();
  await expect(timeline.getByRole("listitem")).toHaveCount(2);
  await expect(timeline.getByRole("listitem").first()).toContainText("heard as addressed: it says “penny”");
  await expect(timeline.getByRole("listitem").first()).toContainText("to first audio (estimate)");
  await expect(timeline.getByRole("listitem").last()).toContainText("heard as not addressed");
  if (process.env.VOICE_SHOT) await page.screenshot({ path: process.env.VOICE_SHOT, fullPage: false });

  // A live call needs camelRun's browser calls, which mock mode doesn't have: it says so, and nothing else changes.
  await lounge.getByRole("button", { name: "Start a live call" }).click();
  await expect(lounge.getByText("Live voice tests aren't available yet: type what someone says, or play a call")).toBeVisible();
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
