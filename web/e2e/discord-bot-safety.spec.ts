import { expect, test } from "@playwright/test";

/**
 * Settings → Safety limits: one row on the tab, opening a window. A change shows its unsaved changes bar; raising one
 * warns first and saves on Raise limits; Back to defaults saves at once (and waits while something is unsaved).
 */

test("Settings → Safety limits: raise the moderation rate and the channels stop, with the warning; then back to defaults", async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast");
  await page.getByRole("tab", { name: "Settings" }).click();
  const panel = page.getByRole("tabpanel");
  // On the tab: a row like Configuration's, saying the limits are the defaults.
  const row = panel.getByRole("button", { name: "Safety limits" });
  await expect(row).toHaveAccessibleDescription("Default limits");
  await expect(row).toHaveAttribute("aria-haspopup", "dialog");
  await row.click();
  const limits = page.getByRole("dialog", { name: "Safety limits" });
  const rate = limits.getByRole("combobox", { name: "Moderation and role actions a minute" });
  await expect(rate).toHaveText("120 (default)");
  // Nothing changed yet: nothing to save, so no bar.
  const save = limits.getByRole("button", { name: "Save changes", exact: true });
  await expect(save).toHaveCount(0);

  // On the camel app, up to 300.
  await rate.click();
  await expect(page.getByRole("option")).toHaveText(["120 (default)", "300"]);
  await page.getByRole("option", { name: "300" }).click();
  // The runaway-bot stops are one fold deeper; shut, it counts the changed ones.
  const stops = limits.getByRole("button", { name: /^Runaway-bot stops/ });
  await expect(stops).toHaveAttribute("aria-expanded", "false");
  await expect(limits.getByRole("combobox", { name: "channels deleted in 10 minutes" })).toHaveCount(0);
  await stops.click();
  await limits.getByRole("combobox", { name: "channels deleted in 10 minutes" }).click();
  await page.getByRole("option", { name: "25" }).click();
  await limits.getByRole("switch", { name: "Wait instead of failing" }).click();
  await expect(limits.getByRole("switch", { name: "Wait instead of failing" })).toHaveAccessibleDescription("When it hits that rate, actions wait their turn.");
  await expect(stops).toHaveText("Runaway-bot stops · 1 changed");
  await expect(limits.getByText("You have unsaved changes.", { exact: true })).toBeVisible();
  // Closing the window would lose them: held back, the bar turns red.
  await page.keyboard.press("Escape");
  await expect(limits.locator(".dash-save-box")).toHaveAttribute("data-asked", "");
  await expect(limits).toBeVisible();
  await save.click();

  // The warning: what it risks, that Discord's limits still apply, this bot only, recorded.
  const dialog = page.getByRole("alertdialog", { name: "Raise mochi's safety limits?" });
  await expect(dialog).toContainText("nuking a server");
  await expect(dialog).toContainText("Discord's own rate limits still apply");
  await expect(dialog).toContainText("This changes mochi only, and is recorded with your account and the time.");
  await expect(dialog).toContainText("New limits: 300 moderation and role actions a minute (failing past it), 25 channels deleted in 10 minutes.");
  // Cancel saves nothing.
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(limits.getByText(/^Raised /)).toHaveCount(0);
  await save.click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Raise limits" }).click();
  await expect(page.getByText("mochi's safety limits are raised")).toBeVisible();
  await expect(limits.getByText(/^Raised .* by you: 300 moderation and role actions a minute \(failing past it\), 25 channels deleted in 10 minutes\.$/)).toBeVisible();
  await expect(save).toHaveCount(0);
  // Saved, the bar and its Save are gone: the focus is on the window.
  await expect(limits).toBeFocused();

  // Back to defaults: no warning.
  await limits.getByRole("button", { name: "Back to defaults" }).click();
  await expect(page.getByText("mochi is back on the default safety limits")).toBeVisible();
  await expect(limits.getByText(/^Raised /)).toHaveCount(0);
  await expect(rate).toHaveText("120 (default)");
  await expect(save).toHaveCount(0);
  await expect(limits.getByRole("button", { name: "Back to defaults" })).toHaveCount(0);

  // While a change is unsaved there is no Back to defaults (it would only make the bar shake).
  await rate.click();
  await page.getByRole("option", { name: "300" }).click();
  await limits.getByRole("button", { name: "Save changes", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Raise limits" }).click();
  await expect(limits.getByRole("button", { name: "Back to defaults" })).toBeVisible();
  await limits.getByRole("switch", { name: "Wait instead of failing" }).click();
  await expect(limits.getByRole("button", { name: "Back to defaults" })).toHaveCount(0);
  await limits.getByRole("button", { name: "Reset", exact: true }).click();
  await expect(limits.getByRole("button", { name: "Back to defaults" })).toBeVisible();
  // Closed, the row counts what differs from the defaults.
  await limits.getByRole("button", { name: "Close window" }).click();
  await expect(row).toHaveAccessibleDescription("1 changed");
  await expect(row).toBeFocused();
});
