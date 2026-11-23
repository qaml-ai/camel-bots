import { expect, test, type Page } from "@playwright/test";

/** Files in the test channel: attached (picked or pasted), shown, sent with a message; and voice messages, recorded here. */

// A fake microphone, allowed without asking.
test.use({ launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] }, permissions: ["microphone"] });

const message = (page: Page) => page.getByRole("combobox", { name: "Message camel-builder" });
const panel = (page: Page, bot: string) => page.getByRole("region", { name: `${bot}'s test channel` });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

test("files go with the next message: uploaded at once, shown above the box, then in the channel; the bot gets them", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await channel.getByLabel("Files to attach").setInputFiles([{ name: "cat.png", mimeType: "image/png", buffer: PNG }, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hi") }]);
  const staged = channel.getByRole("list", { name: "Files to send" });
  await expect(staged.getByRole("listitem")).toHaveCount(2);
  await staged.getByRole("button", { name: "Remove notes.txt" }).click();
  await expect(staged.getByRole("listitem")).toHaveCount(1);
  // A message may be just its files.
  await channel.getByRole("button", { name: "Send" }).click();
  await expect(staged).toHaveCount(0);
  await expect(channel.getByRole("img", { name: "cat.png" })).toBeVisible();
  await expect(channel.getByRole("article", { name: "camel" }).last()).toContainText("Got cat.png.");
});

test("a voice message: recorded here, sent when stopped, playable, and the bot hears it", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await message(page).fill("@mochi ");
  const channel = panel(page, "mochi");
  await channel.getByRole("button", { name: "Record a voice message" }).click();
  await expect(channel.getByRole("button", { name: "Stop and send the voice message" })).toBeVisible();
  await page.waitForTimeout(1200);
  await channel.getByRole("button", { name: "Stop and send the voice message" }).click();
  // Discord's voice message: its length, and it plays (media-player.tsx; the players have their own spec).
  const voice = channel.getByRole("group", { name: "Voice message" });
  await expect(voice).toContainText(/0:0\d/);
  await voice.getByRole("button", { name: "Play", exact: true }).click();
  await expect(voice.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(channel.getByRole("article", { name: "camel" }).last()).toContainText(/Got your voice message \(\d s\)\./);
});

test("files for camel-builder: attached in the chat's box (a screenshot pasted or picked), sent with the message, shown on it", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await page.getByLabel("Attach files for camel-builder: files").setInputFiles([{ name: "screenshot.png", mimeType: "image/png", buffer: PNG }]);
  const staged = page.getByRole("list", { name: "Files to send" });
  await expect(staged.getByRole("listitem")).toHaveCount(1);
  await message(page).fill("make mochi look like this");
  await message(page).press("Enter");
  await expect(staged).toHaveCount(0);
  const sent = page.getByRole("list", { name: "Attached files" }).last();
  await expect(sent).toContainText("screenshot.png");
  // The block that names the file to camel-builder isn't shown as words.
  await expect(page.getByRole("log", { name: "Messages with camel-builder" })).not.toContainText("<attached>");
});
