import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

const languages = ["es", "pt-BR", "fr", "de", "ja", "hi"];
const catalog = (language: string): Record<string, string> => JSON.parse(
  readFileSync(new URL(`../src/i18n/${language}.json`, import.meta.url), "utf8"),
);

test.use({ viewport: { width: 390, height: 844 } });

/** The header's language drop-down (its name is in the language it shows), and a pick from it by the language's own name. */
const picker = (page: Page) => page.locator("main header").getByRole("combobox");
async function pick(page: Page, name: string) {
  await picker(page).click();
  await page.getByRole("listbox").getByRole("option", { name, exact: true }).click();
}

for (const language of languages) {
  test(`${language}: the landing-page handoff loads translated copy before the draft`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`/new?mock=empty&fast&for=ticket&lang=${language}`);
    const messages = catalog(language);
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toHaveText(messages["What should your ticket bot do?"]);
    await expect(page.locator("html")).toHaveAttribute("lang", language);
    const draft = page.locator("textarea").first();
    await expect(draft).toHaveValue(messages["Let members open a support ticket with a button. Ask for the topic and details in a form, then open a private channel for them and our Staff role, with Claim and Close buttons. Have AI answer first from our FAQ, and post a summary in #ticket-logs when a ticket closes."]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const customDraft = "My own draft: keep {tokens}, /commands and 日本語 exactly.";
    await draft.fill(customDraft);
    await pick(page, "English");
    await expect(heading).toHaveText("What should your ticket bot do?");
    await expect(draft).toHaveValue(customDraft);
    await expect(page).toHaveURL(/for=ticket/);
    await expect(page).toHaveURL(/lang=en/);
    expect(await page.evaluate(() => localStorage.getItem("camel-bots:locale"))).toBe("en");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test("a delayed language load keeps the current copy and cannot overwrite a newer choice", async ({ page }) => {
  let release!: () => void;
  let requested!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const requestSeen = new Promise<void>(resolve => { requested = resolve; });
  await page.route("**/pt-BR-*.js", async route => {
    requested();
    await blocked;
    await route.continue();
  });
  await page.goto("/new?mock=empty&fast&for=ticket&lang=es");
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText(catalog("es")["What should your ticket bot do?"]);
  await pick(page, "Português (Brasil)");
  await requestSeen;
  try {
    await expect(page.locator("html")).toHaveAttribute("lang", "es");
    await expect(heading).toHaveText(catalog("es")["What should your ticket bot do?"]);
    await pick(page, "Français");
    await expect(page.locator("html")).toHaveAttribute("lang", "fr");
    await expect(heading).toHaveText(catalog("fr")["What should your ticket bot do?"]);
  } finally {
    release();
  }
  await page.waitForLoadState("networkidle");
  await expect(page).toHaveURL(/lang=fr/);
  await expect(picker(page)).toHaveText("Français");
});
