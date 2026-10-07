import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

test(
  "profile editor requires confirmation, uploads bounded data, carries current generation and exposes safe Discord fallback",
  { skip: process.platform !== "darwin" && !process.env.RUN_BROWSER_TESTS },
  async () => {
    const vite = await createServer({
      root: process.cwd(),
      configFile: false,
      cacheDir: ".runner-build/profile-vite",
      plugins: [
        react(),
        {
          name: "profile-test-fixture",
          configureServer(server) {
            server.middlewares.use("/profile-fixture", async (_req, res) => {
              res.setHeader("Content-Type", "text/html");
              res.end(
                await server.transformIndexHtml(
                  "/profile-fixture",
                  '<html><body><div id="root"></div><script type="module" src="/tests/fixtures/byob-profile-ui.tsx"></script></body></html>',
                ),
              );
            });
          },
        },
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await vite.listen();
    const browser = await chromium.launch({
      headless: true,
      args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
    });
    try {
      const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        }),
        address = vite.httpServer!.address();
      assert(address && typeof address !== "string");
      const calls: { body: unknown; headers: Record<string, string> }[] = [],
        errors: string[] = [];
      page.setDefaultTimeout(5000);
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/api/bots/*/byob/*/profile", async (route) => {
        calls.push({
          body: route.request().postDataJSON(),
          headers: route.request().headers(),
        });
        await route.fulfill({ json: { status: "unsupported" } });
      });
      await page.goto(`http://127.0.0.1:${address.port}/profile-fixture`);
      await page.getByText("Edit bot name and avatar", { exact: true }).click();
      const save = page.getByRole("button", { name: "Save Discord profile" });
      await page
        .getByLabel("Discord bot name", { exact: true })
        .fill("My new name");
      assert(await save.isDisabled());
      await page.getByLabel(/Bot avatar/).setInputFiles({
        name: "bad.svg",
        mimeType: "image/svg+xml",
        buffer: Buffer.from("<svg/>"),
      });
      await page
        .getByRole("status")
        .filter({ hasText: "Choose a PNG" })
        .waitFor();
      assert.equal(calls.length, 0);
      await page.getByLabel(/I want to change/).check();
      await page.getByRole("button", { name: "Remove avatar" }).click();
      await save.click();
      await page
        .getByRole("status")
        .filter({ hasText: "Use Edit in Discord" })
        .waitFor();
      assert.deepEqual(calls[0].body, {
        credentialGeneration: 7,
        confirm: true,
        username: "My new name",
        avatar: null,
      });
      assert.equal(calls[0].headers["x-csrf-token"], "a".repeat(48));
      assert(await save.isDisabled());
      assert.equal(
        await page
          .getByRole("link", { name: "Edit in Discord" })
          .getAttribute("href"),
        "https://discord.com/developers/applications/1550000000000000002/bot",
      );
      assert.equal(calls.length, 1);
      assert.deepEqual(errors, []);
      assert(!JSON.stringify(calls[0].body).includes("ownerId"));
      assert(!JSON.stringify(calls[0].body).includes("token"));
    } finally {
      await browser.close();
      await vite.close();
    }
  },
);
