import { expect, test } from "@playwright/test";

test("secret hosts: builder prefill, validation, saved hosts and host-only edits", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings&secret=STRIPE_KEY&hosts=api.stripe.com");
  const hosts = page.getByRole("textbox", { name: "Hosts (comma-separated)" });
  await expect(hosts).toHaveValue("api.stripe.com");
  await page.getByLabel("Value", { exact: true }).fill("private-test-key");
  const save = page.getByRole("button", { name: "Save", exact: true });
  for (const invalid of ["*", "com", "*.co.uk", "127.0.0.1", "https://api.stripe.com", "api.stripe.com:443", "api.stripe.com,"]) {
    await hosts.fill(invalid);
    await expect(save).toBeDisabled();
  }
  await page.getByRole("checkbox", { name: "Allow in request body" }).check();
  await hosts.fill("api.stripe.com, *.example.com");
  await expect(save).toBeEnabled();
  await save.click();
  const item = page.locator("li").filter({ has: page.locator("code", { hasText: "STRIPE_KEY" }) });
  await expect(item).toContainText("api.stripe.com, *.example.com");
  await expect(page.getByText("private-test-key", { exact: true })).toHaveCount(0);
  await item.getByRole("button", { name: "Edit STRIPE_KEY" }).click();
  await expect(hosts).toHaveValue("api.stripe.com, *.example.com");
  await expect(page.getByRole("checkbox", { name: "Allow in request body" })).toBeChecked();
  await hosts.fill("api.stripe.com");
  await save.click();
  await expect(item).toContainText("api.stripe.com");
  await expect(item).not.toContainText("*.example.com");
});
