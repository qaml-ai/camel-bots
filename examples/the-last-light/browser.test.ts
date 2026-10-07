import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createPreview } from "./preview.ts";

test("real browser: a three-person adventure, private choices, reload persistence, mobile layout and confirmed reset", async () => {
  const root = mkdtempSync(join(tmpdir(), "last-light-browser-"));
  const app = await createPreview(root);
  await new Promise<void>((r) => app.server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  const browser = await chromium.launch({
    headless: true,
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1100 },
    deviceScaleFactor: 1,
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  const evidence = fileURLToPath(new URL("./evidence/", import.meta.url));
  const screenshot = async (name: string) => {
    if (process.env.LIGHT_CAPTURE === "true") {
      mkdirSync(evidence, { recursive: true });
      await page.screenshot({ path: join(evidence, name), fullPage: true });
    }
  };
  try {
    await page.goto(origin);
    await expect(
      page.getByRole("button", { name: "Meet the keeper" }),
    ).toBeEnabled();
    await screenshot("desktop-welcome.png");
    await page.getByRole("button", { name: "Meet the keeper" }).click();
    await page
      .getByRole("button", { name: "Follow the stars", exact: true })
      .click();
    await expect(page.locator(".embed h3").last()).toHaveText(
      "Chapter 1 · The keeper's map",
    );
    await screenshot("desktop-chapter.png");
    await page.getByRole("button", { name: "Sirius", exact: true }).click();
    await expect(
      page.locator(".embed p").filter({ hasText: "A good guess" }),
    ).toBeVisible();
    await expect(page.locator("#progress-text")).toHaveText("0 of 3 sparks");
    await page.getByRole("button", { name: "Polaris", exact: true }).click();
    await expect(page.locator("#progress-text")).toHaveText("1 of 3 sparks");
    await page.getByLabel("You are rehearsing as").selectOption("Nova");
    await expect(
      page.getByRole("button", { name: "Refraction", exact: true }),
    ).toHaveCount(0);
    await page.getByRole("button", { name: "Rejoin the adventure" }).click();
    await page.getByRole("button", { name: "Refraction", exact: true }).click();
    await expect(page.locator("#progress-text")).toHaveText("2 of 3 sparks");
    await page.reload();
    await expect(page.locator("#progress-text")).toHaveText("2 of 3 sparks");
    await page.getByLabel("You are rehearsing as").selectOption("Sol");
    await page.getByRole("button", { name: "Rejoin the adventure" }).click();
    await page
      .getByRole("button", { name: "A generator", exact: true })
      .click();
    await expect(page.locator("#progress-text")).toHaveText("3 of 3 sparks");
    await expect(page.locator("#crew-list")).toContainText("Miguel");
    await expect(page.locator("#crew-list")).toContainText("Nova");
    await expect(page.locator("#crew-list")).toContainText("Sol");
    await expect(page.locator("#scene")).toHaveClass(/lit/);
    await expect(page.locator(".beams")).toHaveCSS("opacity", "1");
    await expect(page.locator("#toast")).toBeHidden({ timeout: 8000 });
    await screenshot("desktop-complete.png");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator("#chat").evaluate((chat) => {
      chat.scrollTop = chat.scrollHeight;
    });
    await screenshot("mobile-complete.png");
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      true,
    );
    await page.getByRole("button", { name: "Reset rehearsal data" }).click();
    await page
      .getByRole("button", { name: "Start fresh", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page.locator("#progress-text")).toHaveText("3 of 3 sparks");
    await page
      .getByLabel("Type THE LAST LIGHT to confirm")
      .fill("THE LAST LIGHT");
    await page
      .getByRole("button", { name: "Start fresh", exact: true })
      .click();
    await expect(page.getByRole("dialog")).not.toBeVisible();
    await expect(
      page.getByRole("button", { name: "Meet the keeper" }),
    ).toBeVisible();
    await expect(page.locator("#progress-text")).toHaveText("0 of 3 sparks");
    await page.reload();
    await expect(page.locator("#progress-text")).toHaveText("0 of 3 sparks");
    await page.getByRole("button", { name: "Runtime details" }).click();
    await expect(page.locator("#details")).toContainText("no live Discord");
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
