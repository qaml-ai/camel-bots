import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";

async function account(page: Page, initial: string | null) {
  let preferredLocale = initial;
  const patches: string[] = [];
  await page.route("**/api/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === "/api/me") {
      if (request.method() === "PATCH") {
        preferredLocale = request.postDataJSON().preferredLocale;
        patches.push(preferredLocale!);
      }
      return route.fulfill({ json: { id: "language-user", name: "Rowan", preferredLocale, termsAgreed: true } });
    }
    if (path === "/api/bots" || path === "/api/guilds") return route.fulfill({ json: [] });
    if (request.method() === "POST") return route.fulfill({ status: 204 });
    return route.fulfill({ status: 503, json: { error: "unavailable" } });
  });
  return { patches, language: () => preferredLocale };
}
/** The create flow's language drop-down (its name is in the language it shows), and a pick by the language's own name. */
const picker = (page: Page) => page.locator("main header").getByRole("combobox");
const NAMES: Record<string, string> = { en: "English", hi: "हिन्दी", ja: "日本語" };
async function pick(page: Page, code: string) {
  await picker(page).click();
  await page.getByRole("listbox").getByRole("option", { name: NAMES[code], exact: true }).click();
}

test("saved account language wins over browser storage and changing it survives a fresh visit", async ({ page }) => {
  const saved = await account(page, "hi");
  await page.addInitScript(() => localStorage.setItem("camel-bots:locale", "de"));
  await page.goto("/new?for=ticket");
  await expect(picker(page)).toHaveText(NAMES.hi);
  const hindi = JSON.parse(readFileSync(new URL("../../src/i18n/hi.json", import.meta.url), "utf8"));
  await expect(page.locator("textarea").first()).toHaveValue(hindi["Let members open a support ticket with a button. Ask for the topic and details in a form, then open a private channel for them and our Staff role, with Claim and Close buttons. Have AI answer first from our FAQ, and post a summary in #ticket-logs when a ticket closes."]);
  expect(saved.patches).toEqual([]);
  await pick(page, "ja");
  await expect.poll(saved.language).toBe("ja");
  expect(saved.patches).toEqual(["ja"]);
  await page.goto("/new");
  await expect(picker(page)).toHaveText(NAMES.ja);
  await expect(page.locator("html")).toHaveAttribute("lang", "ja");
  expect(saved.patches).toEqual(["ja"]);
});

test("a landing-page language becomes the account and builder preference", async ({ page }) => {
  const saved = await account(page, "de");
  await page.goto("/new?for=ticket&lang=hi");
  await expect(picker(page)).toHaveText(NAMES.hi);
  await expect.poll(saved.language).toBe("hi");
  expect(saved.patches).toEqual(["hi"]);
  await expect(page).toHaveURL(/for=ticket/);
});

test("quick picker changes save in order", async ({ page }) => {
  const saved = await account(page, "en");
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/me", async route => {
    if (route.request().method() === "PATCH" && route.request().postDataJSON().preferredLocale === "hi") await blocked;
    await route.fallback();
  });
  await page.goto("/new");
  await pick(page, "hi");
  await expect(picker(page)).toHaveText(NAMES.hi);
  await pick(page, "en");
  await expect(picker(page)).toHaveText(NAMES.en);
  release();
  await expect.poll(saved.language).toBe("en");
  await expect.poll(() => saved.patches).toEqual(["hi", "en"]);
  await expect(picker(page)).toHaveText(NAMES.en);
});

test("the first builder form waits for a landing-page language to be saved", async ({ page }) => {
  const saved = await account(page, "en");
  let release!: () => void;
  let requested!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const saving = new Promise<void>(resolve => { requested = resolve; });
  await page.route("**/api/me", async route => {
    if (route.request().method() === "PATCH") {
      requested();
      await blocked;
    }
    await route.fallback();
  });
  await page.goto("/new?for=ticket&lang=hi");
  await saving;
  try {
    await expect(page.locator("textarea")).toHaveCount(0);
    expect(saved.language()).toBe("en");
  } finally {
    release();
  }
  await expect(picker(page)).toHaveText(NAMES.hi);
  expect(saved.language()).toBe("hi");
});


test("a rolling deploy with an older API still opens the localized app", async ({ page }) => {
  const saved = await account(page, null);
  await page.route("**/api/me", route => route.fulfill({ json: { id: "language-user", name: "Rowan", termsAgreed: true } }));
  await page.goto("/new?lang=hi");
  await expect(picker(page)).toHaveText(NAMES.hi);
  await expect(page.locator("textarea").first()).toBeVisible();
  expect(saved.patches).toEqual([]);
});
