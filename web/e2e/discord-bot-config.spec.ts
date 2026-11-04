import { expect, test } from "@playwright/test";
import type { MockWindow } from "./mock-discord";

test("configuration controls save, hide dependent fields, reset defaults and isolate previews", { tag: "@smoke" }, async ({ page }) => {
  await page.goto("/bots/bot_mochi?mock=seeded&fast&tab=settings");
  await page.getByRole("tab", { name: "Settings", exact: true }).click();
  const config = page.getByRole("region", { name: "Configuration", exact: true });
  await expect(config.getByLabel("Enabled", { exact: true })).toBeChecked();
  await config.getByLabel("Greeting", { exact: true }).fill("Welcome back");
  await config.getByLabel("Tone", { exact: true }).selectOption("formal");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("5");
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  const saved = await page.evaluate(async () => (window as unknown as MockWindow).api.botConfig("bot_mochi"));
  expect(saved.values).toMatchObject({ greeting: "Welcome back", tone: "formal", cooldown: 5 });
  await config.getByLabel("Enabled", { exact: true }).uncheck();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveCount(0);
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  await config.getByLabel("Configuration mode").selectOption("preview");
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  await config.getByLabel("Greeting", { exact: true }).fill("Preview greeting");
  await config.getByRole("button", { name: "Save preview settings", exact: true }).click();
  await expect(config.getByRole("button", { name: "Save preview settings", exact: true })).toBeDisabled();
  await config.getByLabel("Configuration mode").selectOption("live");
  await expect(config.getByLabel("Enabled", { exact: true })).not.toBeChecked();
  await config.getByRole("button", { name: "Reset all settings to defaults", exact: true }).click();
  await expect(config.getByLabel("Greeting", { exact: true })).toHaveValue("Hello!");
  await config.getByLabel("Cooldown (seconds)", { exact: true }).fill("");
  await config.getByRole("button", { name: "Save settings", exact: true }).click();
  await expect(config.getByRole("alert")).toContainText("Enter a number");
  // Reset must also discard unsaved edits when the server is already at its defaults (same revision).
  await config.getByRole("button", { name: "Reset all settings to defaults", exact: true }).click();
  await expect(config.getByLabel("Cooldown (seconds)", { exact: true })).toHaveValue("30");
  await expect(config.getByRole("alert")).toHaveCount(0);
  await expect(config.getByRole("button", { name: "Save settings", exact: true })).toBeDisabled();
  await page.screenshot({ path: "/tmp/bot-config-settings.png", fullPage: true });
});
