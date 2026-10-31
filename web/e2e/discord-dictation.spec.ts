import { expect, test, type Page } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

/** The microphone in "What should your bot do?": Chromium's fake microphone, the mock server's transcription. */

test.use({ launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] }, permissions: ["microphone"] });

const box = (page: Page) => page.getByRole("textbox", { name: "What should your bot do?" });
const mic = (page: Page) => page.getByRole("button", { name: "Speak instead of typing" });
const stop = (page: Page) => page.getByRole("button", { name: "Stop recording" });
const SAID = "Welcome new members and give them a role.";

/** Whether the page's microphone is on, and what it last sent to be transcribed. */
async function watch(page: Page) {
  await page.addInitScript(() => {
    const seen = { tracks: [] as MediaStreamTrack[] };
    (window as unknown as { seen: typeof seen }).seen = seen;
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const stream = await real(constraints);
      seen.tracks.push(...stream.getTracks());
      return stream;
    };
  });
}
const micOn = (page: Page) => page.evaluate(() => (window as unknown as { seen: { tracks: MediaStreamTrack[] } }).seen.tracks.some((track) => track.readyState === "live"));

test("once to start, again to stop: the words go at the cursor, and the microphone stops", async ({ page }) => {
  await watch(page);
  await page.goto("/new?mock=seeded&fast");
  await page.evaluate(() => {
    const { api } = window as unknown as MockWindow;
    const dictate = api.dictate.bind(api);
    api.dictate = async (audio, options) => {
      (window as unknown as { heard: unknown }).heard = { type: audio.type, size: audio.size, head: String.fromCharCode(...new Uint8Array(await audio.slice(0, 4).arrayBuffer())), rate: new DataView(await audio.slice(24, 28).arrayBuffer()).getUint32(0, true) };
      return dictate(audio, options);
    };
  });
  await box(page).fill("A bot. Ends here");
  await box(page).evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(6, 6));

  await mic(page).click();
  await expect(stop(page)).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Recording" })).toBeAttached();
  expect(await micOn(page)).toBe(true);
  await page.waitForTimeout(1_000);
  await stop(page).click();
  expect(await micOn(page)).toBe(false);

  await expect(box(page)).toHaveValue(`A bot. ${SAID} Ends here`);
  await expect(mic(page)).toBeVisible();
  await expect(box(page)).toBeFocused();
  expect(await box(page).evaluate((element: HTMLTextAreaElement) => element.selectionEnd)).toBe(`A bot. ${SAID}`.length);
  // 16 kHz WAV (32 kB a second), about as long as it recorded for.
  const heard = await page.evaluate(() => (window as unknown as { heard: { type: string; size: number; head: string; rate: number } }).heard);
  expect(heard).toMatchObject({ type: "audio/wav", head: "RIFF", rate: 16_000 });
  expect(heard.size).toBeGreaterThan(16_000);
  // The person can go on typing.
  await box(page).press("End");
  await box(page).pressSequentially("!");
  await expect(box(page)).toHaveValue(`A bot. ${SAID} Ends here!`);
});

test("by keyboard, with what it says for a screen reader", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await expect(mic(page)).toBeVisible();
  await mic(page).focus();
  await page.keyboard.press("Enter");
  await expect(stop(page)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(box(page)).toHaveValue(SAID);
});

test("leaving the step stops the microphone, and drops what it heard", async ({ page }) => {
  await watch(page);
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Roll dice");
  await mic(page).click();
  await expect(stop(page)).toBeVisible();
  await box(page).press("Enter");
  await expect(box(page)).toBeHidden();
  await expect.poll(() => micOn(page)).toBe(false);
});

test("a transcription that fails says so and keeps the words; nothing heard says so too", async ({ page }) => {
  await page.goto("/new?mock=seeded&fast");
  await box(page).fill("Mine");
  await page.evaluate(() => {
    (window as unknown as MockWindow).api.dictate = async () => {
      throw new Error("no");
    };
  });
  await mic(page).click();
  await stop(page).click();
  await expect(page.getByText("That didn't work. Try again, or type it.")).toBeVisible();
  await expect(box(page)).toHaveValue("Mine");

  await page.evaluate(() => {
    (window as unknown as MockWindow).api.dictate = async () => ({ text: "  " });
  });
  await mic(page).click();
  await stop(page).click();
  await expect(page.getByText("Didn't catch that. Try again.")).toBeVisible();
  await expect(box(page)).toHaveValue("Mine");
});

test("a microphone refused, or none: a short message, and typing still works", async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { refuse: string }).refuse = "NotAllowedError";
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("no", (window as unknown as { refuse: string }).refuse);
    };
  });
  await page.goto("/new?mock=seeded&fast");
  await mic(page).click();
  await expect(page.getByText("Microphone blocked. Allow it in your browser, or type instead.")).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { refuse: string }).refuse = "NotFoundError";
  });
  await expect(mic(page)).toBeVisible();
  await mic(page).click();
  await expect(page.getByText("Couldn't use a microphone. You can type instead.")).toBeVisible();
  await box(page).fill("Typed");
  await expect(box(page)).toHaveValue("Typed");
});

test("a browser that can't record has no button", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "mediaDevices", { value: undefined });
  });
  await page.goto("/new?mock=seeded&fast");
  await expect(box(page)).toBeVisible();
  await expect(mic(page)).toHaveCount(0);
});
