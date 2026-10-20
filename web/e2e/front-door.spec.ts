import { expect, test, type Page } from "@playwright/test";

/**
 * The front door: `/` signed out, the sign-in page as on every page, whose views and sign-ins alone are counted, with
 * how the visit came (lib/front-door.ts). What the real client sends is in e2e/production/front-door.spec.ts.
 */

const signIn = (page: Page) => page.getByRole("button", { name: "Sign in with Discord" });
const dialog = (page: Page) => page.getByRole("alertdialog", { name: "Our Terms and Privacy Policy" });
/** What the front door counted, as `event:source` (the mock keeps it in sessionStorage). */
const counted = (page: Page) => page.evaluate(() => JSON.parse(window.sessionStorage.getItem("camel-bots:mock:front-door") ?? "[]") as string[]);

test("/ signed out counts its view and its sign-in; the sign-in page elsewhere counts nothing", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect.poll(() => counted(page)).toEqual(["view:direct"]);

  for (const path of ["/bots/bot_mochi?fast", "/new?fast"]) {
    await page.goto(path);
    await expect(signIn(page)).toBeVisible();
  }
  await signIn(page).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  expect(await counted(page)).toEqual(["view:direct"]);

  await page.goto("/?mock=new&fast");
  await signIn(page).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  expect(await counted(page)).toEqual(["view:direct", "view:direct", "sign_in:direct"]);
});

test("each count says how the visit came: a link's source, another site, or back from a sign-in that didn't finish", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=new&fast&ref=nav-login", { referer: "https://camelai.com/" });
  await expect(page.getByText("You're signed out.")).toBeVisible();
  await expect.poll(() => counted(page)).toEqual(["view:ref"]);
  await page.goto("/?mock=new&fast", { referer: "https://www.google.com/" });
  await expect.poll(() => counted(page)).toEqual(["view:ref", "view:referrer"]);
  await signIn(page).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  await page.goto("/?mock=new&fast&signinError=signin_cancelled", { referer: "https://discord.com/" });
  await expect(page.getByRole("alert")).toHaveText("You cancelled on Discord. Sign in whenever you're ready.");
  await signIn(page).click();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  expect(await counted(page)).toEqual(["view:ref", "view:referrer", "sign_in:referrer", "view:retry", "sign_in:retry"]);
});

test("landing on / after signing out isn't a visit: neither it nor its sign-in counts", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/?mock=seeded&fast&mockTerms=ask");
  await dialog(page).getByRole("button", { name: "Sign out" }).click();
  await expect(signIn(page)).toBeFocused();
  await signIn(page).click();
  await expect(page.getByRole("combobox", { name: "Message camel-builder" })).toBeVisible();
  expect(await counted(page)).toEqual([]);
});

test("a reload is the same visit; Back to it is a retry; a double click counts one sign-in", async ({ page }) => {
  await page.goto("/?mock=new&fast");
  await expect.poll(() => counted(page)).toEqual(["view:direct"]);
  await page.reload();
  await expect(signIn(page)).toBeVisible();
  // Another page, then Back: as Back from Discord's sign-in.
  await page.goto("/new?fast");
  await expect(signIn(page)).toBeVisible();
  await page.goBack();
  await expect.poll(() => counted(page)).toEqual(["view:direct", "view:retry"]);
  await signIn(page).dblclick();
  await expect(page.getByRole("heading", { name: "What should your bot do?" })).toBeVisible();
  expect(await counted(page)).toEqual(["view:direct", "view:retry", "sign_in:retry"]);
});
