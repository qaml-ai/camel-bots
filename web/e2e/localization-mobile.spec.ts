import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";

const languages = ["es", "pt-BR", "fr", "de", "ja", "hi"];
const catalog = (language: string): Record<string, string> => JSON.parse(
  readFileSync(new URL(`../src/i18n/${language}.json`, import.meta.url), "utf8"),
);

test.use({ viewport: { width: 390, height: 844 } });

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
    await expect(draft).not.toBeEmpty();
    const customDraft = "My own draft: keep {tokens}, /commands and 日本語 exactly.";
    await draft.fill(customDraft);
    const picker = page.locator('select:has(option[value="hi"]):visible');
    await picker.selectOption("en");
    await expect(heading).toHaveText("What should your ticket bot do?");
    await expect(draft).toHaveValue(customDraft);
    await expect(page).toHaveURL(/for=ticket/);
    await expect(page).toHaveURL(/lang=en/);
    expect(await page.evaluate(() => localStorage.getItem("camel-bots:locale"))).toBe("en");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}
