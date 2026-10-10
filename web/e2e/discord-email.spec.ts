import { expect, test, type Page } from "@playwright/test";

/**
 * The account menu's "Email me about my bots" (src/api/user-email.ts): the address Discord gave at sign-in, and a switch
 * that unsubscribes from all camel bots email (as every email's link does). Without an address, it isn't there.
 */

const account = (page: Page) => page.getByRole("button", { name: "Rowan: your account" });

test("the account menu shows the address and turns all email off and on", async ({ page }) => {
  await page.goto("/?mock=seeded&fast");
  await account(page).click();
  const email = page.getByRole("menuitemcheckbox", { name: /Email me about my bots/ });
  await expect(email).toContainText("rowan@example.com");
  await expect(email).toHaveAttribute("aria-checked", "true");
  const notices = page.getByRole("menuitemcheckbox", { name: /Tell me when a bot goes offline/ });
  await expect(notices).toContainText("A DM from camel, and an email to rowan@example.com");
  // The menu stays open: what changed shows on the item.
  await email.click();
  await expect(email).toHaveAttribute("aria-checked", "false");
  await expect(notices).toContainText("A DM from camel");
  await expect(notices).not.toContainText("an email");
  await email.click();
  await expect(email).toHaveAttribute("aria-checked", "true");
});
