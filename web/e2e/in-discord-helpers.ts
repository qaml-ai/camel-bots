import { type Locator } from "@playwright/test";

/** Chromium dispatches a paste with the same clipboard payload the secret box gets from Discord. */
export async function pasteSecret(field: Locator, value: string) {
  await field.focus();
  await field.evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, value);
}

export const sampleToken = ["a".repeat(22), "abcd", "b".repeat(24)].join(".");
