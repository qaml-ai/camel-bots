import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

test(
  "managed connections UI validates links and sends only selection data; disconnect affects one binding",
  { skip: process.platform !== "darwin" && !process.env.RUN_BROWSER_TESTS },
  async () => {
    const vite = await createServer({
      root: process.cwd(),
      configFile: false,
      cacheDir: ".runner-build/managed-vite",
      plugins: [
        react(),
        {
          name: "managed-test-fixture",
          configureServer(server) {
            server.middlewares.use("/managed-fixture", async (_req, res) => {
              res.setHeader("Content-Type", "text/html");
              res.end(
                await server.transformIndexHtml(
                  "/managed-fixture",
                  '<html><body><div id="root"></div><script type="module" src="/tests/fixtures/managed-ui.tsx"></script></body></html>',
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
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({
          viewport: { width: 390, height: 844 },
        }),
        address = vite.httpServer!.address();
      assert(address && typeof address !== "string");
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${address.port}/managed-fixture`);
      await page
        .getByLabel("Discord channel links")
        .waitFor()
        .catch(async () => {
          throw Error(
            "Fixture errors: " +
              errors.join(" | ") +
              " Body: " +
              (await page.locator("body").innerText()),
          );
        });
      const links = page.getByLabel("Discord channel links");
      await links.fill(
        "https://discord.com/channels/1556799757756661770/1556799758314635327\nhttps://discord.com/channels/1556799757756661771/1556799758314635328",
      );
      await page
        .getByRole("button", { name: "Authorize server and channels" })
        .click();
      await page.getByRole("alert").waitFor();
      assert.match(await page.getByRole("alert").innerText(), /one server/);
      assert.deepEqual(
        await page.evaluate(() => (window as any).managedRequests),
        [],
      );
      await links.fill(
        "https://discord.com/channels/1556799757756661770/1556799758314635327\nhttps://discord.com/channels/1556799757756661770/1556799758314635328",
      );
      await page.getByRole("checkbox").uncheck();
      await page
        .getByRole("button", { name: "Authorize server and channels" })
        .click();
      await page.waitForFunction(
        () => (window as any).managedRequests.length === 1,
      );
      assert.deepEqual(
        await page.evaluate(() => (window as any).managedRequests[0]),
        {
          guildId: "1556799757756661770",
          channelIds: ["1556799758314635327", "1556799758314635328"],
          defaultMessages: false,
        },
      );
      await page
        .getByRole("button", { name: "Disconnect this connection" })
        .click();
      await page.getByText(/Disconnected/).waitFor();
      assert.deepEqual(
        await page.evaluate(() => (window as any).managedRequests[1]),
        { disconnect: "fixture-binding" },
      );
      assert.match(
        await page.locator("body").innerText(),
        /Buttons, modals, DMs and scheduled events are not available/,
      );
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth,
      );
      assert.equal(overflow, false);
    } finally {
      await browser.close();
      await vite.close();
    }
  },
);
