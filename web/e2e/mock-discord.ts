import { expect, type Page } from "@playwright/test";
import type { Api } from "../src/api/contract";

/** The mock server, reached from inside the page in mock mode: `const { api } = window as unknown as MockWindow`. */
export type MockWindow = { api: Api };

/**
 * Authorize on the pretend Discord page in its own tab. The page closes its tab as it authorizes (as Discord's can),
 * so the click may not get to return ("Target page… has been closed"): wait for the tab to close instead.
 */
export async function authorize(discord: Page) {
  await Promise.all([
    discord.waitForEvent("close"),
    discord
      .getByRole("button", { name: "Authorize" })
      .click()
      .catch(() => {}),
  ]);
  expect(discord.isClosed()).toBe(true);
}
