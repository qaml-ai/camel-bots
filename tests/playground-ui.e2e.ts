import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createApp } from "../server/app.ts";

test(
  "browser playground persists messages/reload and requires typed reset confirmation",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "playground-ui-")),
      probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const origin = `http://127.0.0.1:${port}`;
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await instance.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({ headless: true }),
      page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await page.goto(origin);
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.getByLabel("Bot name").fill("Persistent counter");
      await page.getByLabel("Describe your bot").fill("draft only");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(
        page.getByText("Draft saved. Your changes are unpublished."),
      ).toBeVisible();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      const send = page.getByRole("button", { name: "Send test message" });
      await send.click();
      await expect(page.getByText(/You are mention #1\./)).toBeVisible();
      await send.click();
      await expect(page.getByText(/You are mention #2\./)).toBeVisible();
      await page.reload();
      await page
        .locator("nav button")
        .filter({ hasText: "Persistent counter" })
        .click();
      await page.getByRole("button", { name: "Details", exact: true }).click();
      await send.click();
      await expect(page.getByText(/You are mention #3\./)).toBeVisible();
      await page
        .getByRole("button", { name: "Reset test data", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Confirm reset" }),
      ).toBeDisabled();
      await page.getByRole("button", { name: "Cancel reset" }).click();
      await send.click();
      await expect(page.getByText(/You are mention #4\./)).toBeVisible();
      await page
        .getByRole("button", { name: "Reset test data", exact: true })
        .click();
      await page
        .getByLabel("Reset bot name confirmation")
        .fill("Persistent counter");
      await page.getByRole("button", { name: "Confirm reset" }).click();
      await expect(
        page.getByRole("dialog", { name: "Reset test data" }),
      ).toHaveCount(0);
      await expect(
        page.getByText(/Previous data retained for recovery/),
      ).toBeVisible();
      await send.click();
      await expect(page.getByText(/You are mention #1\./)).toBeVisible();
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
