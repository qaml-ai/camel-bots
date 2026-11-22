import { expect, test } from "@playwright/test";

/** A client secret camel-builder asked for, on its own page (where a Discord DM's link goes): never pasted into Discord. */
test("the client secret page: the redirect to add, the secret checked, then saved privately", async ({ page }) => {
  await page.goto("/client-secret/s1?mock=apps&fast");
  await expect(page.getByRole("heading", { name: /'s client secret$/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: /\/auth\/install\/callback$/ })).toBeVisible();
  await expect(page.getByRole("link", { name: /'s OAuth2 page \(opens in a new tab\)/ })).toHaveAttribute("href", /\/oauth2$/);
  const field = page.getByLabel(/'s Client Secret$/);
  await field.fill("wrong-secret-0123456789");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Discord didn't accept that secret");
  await field.fill("the-right-secret-0123456789");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("camel-builder never saw it");
});

test("the client secret page: a request answered elsewhere says so in the server's words, with no Try again", async ({ page }) => {
  await page.goto("/client-secret/s1?mock=apps&fast&mockSecretRequest=closes");
  const field = page.getByLabel(/'s Client Secret$/);
  await field.fill("the-right-secret-0123456789");
  await field.press("Enter");
  await expect(page.getByRole("alert")).toContainText("A client secret was added for this already.");
  await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  // The field stays focused while it's checked (read-only, not disabled), so a keyboard goes on from there.
  await expect(field).toBeFocused();
});
