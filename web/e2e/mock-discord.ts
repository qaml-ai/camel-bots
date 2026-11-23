import { expect, type Page } from "@playwright/test";
import type { Api } from "../src/api/contract";

/** The mock server, reached from inside the page in mock mode: `const { api } = window as unknown as MockWindow`. */
export type MockWindow = { api: Api };

/** Picks a server on the pretend Discord install page: its Server select, drawn as Discord's (click, then the line). */
export async function chooseServer(page: Page, name: string) {
  await page.getByRole("combobox", { name: "Server" }).click();
  await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
}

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

/**
 * Does what opens a page of the app in a new tab, and gives that tab. The mock server lives in a tab's own storage,
 * which a new tab does not get (a real sign-in is shared by every tab), so the new tab is handed this tab's before it
 * loads.
 */
export async function inNewTab(page: Page, act: () => Promise<void>): Promise<Page> {
  const kept = await page.evaluate(() => Object.fromEntries(["camel-bots:mock", "camel-bots:mock:fast"].map((key) => [key, window.sessionStorage.getItem(key)])));
  await page.context().addInitScript((items: Record<string, string | null>) => {
    try {
      for (const [key, value] of Object.entries(items)) if (value !== null && window.sessionStorage.getItem(key) === null) window.sessionStorage.setItem(key, value);
    } catch {
      // The blank page a new tab starts on has no storage.
    }
  }, kept);
  const popup = page.waitForEvent("popup");
  await act();
  return popup;
}
