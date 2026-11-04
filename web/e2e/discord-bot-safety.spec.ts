import { expect, test } from "@playwright/test";

/** Settings → Safety limits: raising one warns first and saves on Raise limits; Back to defaults saves at once. */

test("Settings → Safety limits: raise the moderation rate and the channels stop, with the warning; then back to defaults", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  await panel.getByRole("button", { name: "Safety limits" }).click();
  const rate = panel.getByRole("combobox", { name: "Moderation and role actions a minute" });
  await expect(rate).toHaveText("120 (default)");
  await expect(panel.getByRole("button", { name: "Save", exact: true })).toBeDisabled();

  // On the camel app, up to 300.
  await rate.click();
  await expect(page.getByRole("option")).toHaveText(["120 (default)", "300"]);
  await page.getByRole("option", { name: "300" }).click();
  await panel.getByRole("combobox", { name: "channels deleted in 10 minutes" }).click();
  await page.getByRole("option", { name: "25" }).click();
  await panel.getByRole("switch", { name: "Wait instead of failing" }).click();
  await panel.getByRole("button", { name: "Save", exact: true }).click();

  // The warning: what it risks, that Discord's limits still apply, this bot only, recorded.
  const dialog = page.getByRole("alertdialog", { name: "Raise mochi's safety limits?" });
  await expect(dialog).toContainText("nuking a server");
  await expect(dialog).toContainText("Discord's own rate limits still apply");
  await expect(dialog).toContainText("This changes mochi only, and is recorded with your account and the time.");
  await expect(dialog).toContainText("New limits: 300 moderation and role actions a minute (failing past it), 25 channels deleted in 10 minutes.");
  // Cancel saves nothing.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(panel.getByText(/^Raised /)).toHaveCount(0);
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Raise limits" }).click();
  await expect(page.getByText("mochi's safety limits are raised")).toBeVisible();
  await expect(panel.getByText(/^Raised .* by you: 300 moderation and role actions a minute \(failing past it\), 25 channels deleted in 10 minutes\.$/)).toBeVisible();

  // Back to defaults: no warning.
  await panel.getByRole("button", { name: "Back to defaults" }).click();
  await expect(page.getByText("mochi is back on the default safety limits")).toBeVisible();
  await expect(panel.getByText(/^Raised /)).toHaveCount(0);
  await expect(rate).toHaveText("120 (default)");
});
