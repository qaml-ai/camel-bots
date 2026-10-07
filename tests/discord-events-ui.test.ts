import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";

test(
  "event settings UI exposes all five events, approval reasons, alias validation and opt-in controls",
  { skip: process.platform !== "darwin" && !process.env.RUN_BROWSER_TESTS },
  async () => {
    const vite = await createServer({
      root: process.cwd(),
      configFile: false,
      cacheDir: ".runner-build/event-vite",
      plugins: [
        react(),
        {
          name: "event-fixture",
          configureServer(server) {
            server.middlewares.use("/event-fixture", async (_req, res) => {
              res.setHeader("Content-Type", "text/html");
              res.end(
                await server.transformIndexHtml(
                  "/event-fixture",
                  '<html><body><div id="root"></div><script type="module" src="/tests/fixtures/event-ui.tsx"></script></body></html>',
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
      await page.goto(`http://127.0.0.1:${address.port}/event-fixture`);
      await page.getByLabel("Bot alias", { exact: true }).fill("helper");
      await page.getByLabel("Buttons", { exact: true }).check();
      await page.getByLabel("Reactions", { exact: true }).check();
      for (const label of [
        "Member joins",
        "Direct messages",
        "Messages without mentions",
      ])
        assert(await page.getByLabel(label, { exact: true }).isDisabled());
      assert.match(
        await page.locator("body").innerText(),
        /Discord approval for Guild Members/,
      );
      assert.match(await page.locator("body").innerText(), /Shared bot DMs/);
      assert.deepEqual(JSON.parse(await page.locator("output").innerText()), {
        alias: "helper",
        events: {
          buttons: true,
          memberJoins: false,
          directMessages: false,
          reactions: true,
          nonMentionMessages: false,
        },
      });
      await page.getByLabel("Bot alias", { exact: true }).fill("Bad Alias");
      await page.getByRole("alert").waitFor();
      assert.equal(
        await page
          .getByLabel("Bot alias", { exact: true })
          .getAttribute("aria-invalid"),
        "true",
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await vite.close();
    }
  },
);
