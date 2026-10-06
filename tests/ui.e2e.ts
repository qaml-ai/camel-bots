import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createApp } from "../server/app.ts";
test(
  "real headless browser: opt-in source workspace, versioned save, native workerd rehearsal, immutable simulated publish/stop/redeploy/reload",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const portProbe = createServer();
    await new Promise<void>((r) => portProbe.listen(0, "127.0.0.1", r));
    const port = (portProbe.address() as { port: number }).port;
    await new Promise<void>((r) => portProbe.close(() => r()));
    const origin = `http://127.0.0.1:${port}`,
      root = mkdtempSync(join(tmpdir(), "source-ui-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await instance.app.listen({ host: "127.0.0.1", port });
    const browser = await chromium.launch({ headless: true }),
      page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }),
      errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      await page.goto(origin);
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.getByLabel("Bot name").fill("Synthetic UI");
      await page.getByRole("button", { name: "Meet your bot" }).click();
      await expect(page.getByText("Fixture builder")).toBeVisible();
      await expect(page.getByText("simulated hosting")).toBeVisible();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      await page.getByRole("button", { name: "Use source workspace" }).click();
      await expect(
        page.getByText("4 files in the last immutable package"),
      ).toBeVisible();
      const text = page.getByLabel("Source code");
      const original = await text.inputValue();
      await text.fill(
        original.replace("Hey {author}!", "Browser hi {author}!"),
      );
      await page.getByRole("button", { name: "Save source" }).click();
      await expect(
        page.getByRole("button", { name: "Save source" }),
      ).toBeDisabled();
      await page
        .getByRole("button", { name: "Playground", exact: true })
        .click();
      await page.getByRole("button", { name: "Send test message" }).click();
      await expect(
        page.getByText("Browser hi Miguel! You are mention #1.", {
          exact: true,
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Run checks" }).click();
      await expect(
        page.getByText("Keeps state across process restarts"),
      ).toBeVisible();
      await expect(page.locator(".checks .fail")).toHaveCount(0);
      await page.getByRole("button", { name: "Releases", exact: true }).click();
      await page
        .getByRole("button", { name: "Publish simulated release" })
        .click();
      await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
      await expect(page.locator(".hosting-card strong")).toHaveText("Running");
      const bot = instance.store.list("local-owner")[0],
        release = bot.versions[0].sourceRelease!;
      assert(release?.packageHash);
      assert.equal(
        bot.versions[0].tests!.sourceRelease!.packageHash,
        release.packageHash,
      );
      await page.getByRole("button", { name: "Stop bot" }).click();
      await expect(page.locator(".hosting-card strong")).toHaveText("Stopped");
      await page.getByRole("button", { name: "Redeploy", exact: true }).click();
      await page.getByRole("button", { name: "Keep data & redeploy" }).click();
      await expect(page.locator(".hosting-card strong")).toHaveText("Running");
      await page.reload();
      await page
        .locator("nav button")
        .filter({ hasText: "Synthetic UI" })
        .click();
      await page.getByRole("button", { name: "Source", exact: true }).click();
      assert.match(
        await page.getByLabel("Source code").inputValue(),
        /Browser hi/,
      );
      assert.equal(
        instance.store.list("local-owner")[0].versions[0].sourceRelease!
          .packageHash,
        release.packageHash,
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await instance.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
