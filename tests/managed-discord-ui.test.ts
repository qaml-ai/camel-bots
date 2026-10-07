import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

test(
  "managed connections UI uses scoped pickers and sends only selection data; disconnect affects one binding",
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
      await page.route("**/api/bots/*/discord-directory**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        const result = path.endsWith("/channels")
          ? {
              channels: [
                { id: "1556799758314635327", name: "general" },
                { id: "1556799758314635328", name: "testing" },
              ],
            }
          : {
              servers: [
                { id: "1556799757756661770", name: "Camel Bots Test" },
                { id: "1556799757756661771", name: "Other server" },
              ],
              expiresAt: Date.now() + 300000,
              authorizationRequired: false,
            };
        await route.fulfill({ json: result });
      });
      await page.goto(`http://127.0.0.1:${address.port}/managed-fixture`);
      await page.getByText(/Authorized until disconnected/).waitFor();
      assert.doesNotMatch(
        await page.locator("body").innerText(),
        /Authorization expired/,
      );
      const server = page.getByLabel("Discord server", { exact: true }),
        channels = page.getByLabel("Discord channels", { exact: true });
      await server.selectOption("1556799757756661770");
      await channels.selectOption([
        "1556799758314635327",
        "1556799758314635328",
      ]);
      // Switching servers immediately clears the old channels/selection.
      await server.selectOption("1556799757756661771");
      assert.equal(
        await page
          .getByRole("button", { name: "Authorize server and channels" })
          .isDisabled(),
        true,
      );
      await server.selectOption("1556799757756661770");
      await channels.selectOption([
        "1556799758314635327",
        "1556799758314635328",
      ]);
      assert.deepEqual(
        await page.evaluate(() => (window as any).managedRequests),
        [],
      );
      await page
        .getByLabel("Handle mentions without a project selector")
        .uncheck();
      await page.getByLabel("Bot alias", { exact: true }).fill("Bad Alias");
      assert(
        await page
          .getByRole("button", { name: "Authorize server and channels" })
          .isDisabled(),
      );
      await page.getByLabel("Bot alias", { exact: true }).fill("helper");
      await page.getByLabel("Buttons", { exact: true }).check();
      await page.getByLabel("Reactions", { exact: true }).check();
      for (const label of [
        "Member joins",
        "Direct messages",
        "Messages without mentions",
      ])
        assert(await page.getByLabel(label, { exact: true }).isDisabled());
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
          alias: "helper",
          events: {
            buttons: true,
            memberJoins: false,
            directMessages: false,
            reactions: true,
            nonMentionMessages: false,
          },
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
        /Modals and scheduled events are not available/,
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
