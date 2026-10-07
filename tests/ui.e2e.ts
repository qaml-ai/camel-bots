import { test } from "node:test";
import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { createApp } from "../server/app.ts";
import { approval } from "./helpers/launch.ts";
import { Store } from "../server/store.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { discordProvider } from "../server/auth-discord.ts";
import { discordEnrollmentProvider } from "../server/discord-enrollment.ts";
test(
  "real browser: confirmed deletion removes an active bot, blocks an in-flight build, and cannot return on reload/back",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delete-ui-"));
    const instance = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
    });
    await instance.app.listen({ host: "127.0.0.1", port: 0 });
    const address = instance.app.server.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    // Match the dynamic fixture port before any request; production origin checks
    // remain unchanged. Recreate using the selected port.
    await instance.app.close();
    const app = await createApp({
      fixture: true,
      dataPath: join(root, "control.sqlite"),
      publicOrigin: origin,
    });
    await app.app.listen({ host: "127.0.0.1", port: address.port });
    const browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
      }),
      page = await browser.newPage();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const entered = new Promise<void>((r) => (started = r));
    try {
      await page.goto(origin);
      await page.getByRole("button", { name: "Open workspace" }).click();
      await page.getByLabel("Bot name").fill("Keep my data");
      await page.getByRole("button", { name: "Meet your bot" }).click();
      const bot = app.store.list("local-owner")[0];
      bot.deployment = {
        version: bot.id,
        machineId: "simulation",
        volumeId: "simulation",
        app: "fixture",
        mode: "mock",
        state: "started",
      };
      app.store.save(bot);
      await page.reload();
      await page.locator("nav button").filter({ hasText: bot.name }).click();
      await page.route(`**/api/bots/${bot.id}/chat`, async (route) => {
        started();
        await gate;
        const response = await route.fetch();
        await route.fulfill({ response });
      });
      await page.getByLabel("Describe your bot").fill("mention counter");
      await page
        .getByRole("button", { name: "Send message", exact: true })
        .click();
      await entered;
      await page
        .getByRole("button", { name: "Delete bot", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toContainText(
        "backups are retained",
      );
      await expect(
        page.getByRole("button", { name: "Confirm deletion" }),
      ).toBeDisabled();
      await page.getByRole("button", { name: "Cancel deletion" }).click();
      assert.equal(app.store.list("local-owner").length, 1);
      await page
        .getByRole("button", { name: "Delete bot", exact: true })
        .click();
      await page.getByLabel("Bot name confirmation").fill(bot.name);
      await page.getByRole("button", { name: "Confirm deletion" }).click();
      await expect(
        page.getByText("Bot removed and disconnected.", { exact: false }),
      ).toBeVisible();
      release();
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
      assert.equal(app.store.deletion(bot.id, bot.owner)?.status, "archived");
      assert.deepEqual(
        app.store.archivedBot(bot.id, bot.owner).files,
        bot.files,
      );
      await page.reload();
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
      await page.evaluate((id) => {
        history.pushState(null, "", "/?connected=" + id);
        dispatchEvent(new PopStateEvent("popstate"));
        history.back();
      }, bot.id);
      await expect(
        page.locator("nav button").filter({ hasText: bot.name }),
      ).toHaveCount(0);
    } finally {
      release?.();
      await browser.close();
      await app.app.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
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
test(
  "real headless browser: public Discord sign-in/create/channel enrollment uses actual web APIs and synthetic provider/Gateway transports without external calls",
  {
    skip:
      process.platform === "linux" && process.env.RUN_BROWSER_TESTS !== "true",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "enrollment-ui-")),
      a = approval(),
      scratch = new Store(join(root, "scratch.sqlite")),
      local = new LocalSourceRuntime(scratch),
      runtime = {
        kind: "camelrun" as const,
        me: () => local.me(),
        createVolume: () => local.createVolume(),
        volume: (id: string) => local.volume(id),
      };
    const user = "1550000000000000001",
      guild = "1550000000000000100",
      channel = "1550000000000000200";
    const request: typeof fetch = async (input, options) => {
      const url = String(input);
      if (url === "https://discord.com/api/oauth2/token")
        return Response.json({
          access_token: "synthetic-ui-access",
          token_type: "Bearer",
          scope: String(
            new URLSearchParams(String(options?.body)).get("code"),
          ).includes("enrollment")
            ? "identify guilds"
            : "identify",
          expires_in: 3600,
        });
      if (url === "https://discord.com/api/v10/users/@me")
        return Response.json({ id: user });
      assert.equal(
        url,
        "https://discord.com/api/v10/users/@me/guilds?limit=200",
      );
      return Response.json([{ id: guild, owner: true, permissions: "0" }]);
    };
    const config = {
      origin: a.host.publicOrigin,
      clientId: a.gatewayApplicationId,
      clientSecret: "synthetic-ui-oauth-secret",
    };
    let allowance: any = null;
    const instance = await createApp({
      launchApproval: a,
      publicAccess: true,
      publicOrigin: a.host.publicOrigin,
      dataPath: join(root, "control.sqlite"),
      sourceRuntime: runtime,
      sourceObjects: new LocalObjectStore(join(root, "objects")),
      identityProvider: discordProvider(config, request),
      enrollmentProvider: discordEnrollmentProvider(config, request),
      hosting: {
        mode: "live",
        enroll: async (bot, proof) =>
          (allowance = {
            owner: bot.owner,
            bot: bot.id,
            guildId: proof.guildId,
            channelIds: [proof.channelId],
            expiresAt: a.host.expiresAt,
          }),
        enrollment: async () => allowance,
        deploy: async () => {
          throw Error("No deployment requested");
        },
        stop: async () => {
          throw Error("No stop requested");
        },
        status: async () => null,
        logs: async () => [],
      },
    });
    const address = await instance.app.listen({ host: "127.0.0.1", port: 0 }),
      browser = await chromium.launch({
        headless: true,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
      }),
      context = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
        serviceWorkers: "block",
      }),
      page = await context.newPage(),
      errors: string[] = [],
      transportTrace: {
        path: string;
        status: number;
        cookieNames: string[];
      }[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === a.host.publicOrigin) {
        if (url.pathname.includes("/discord-directory")) {
          await route.fulfill({
            json: url.pathname.endsWith("/channels")
              ? { channels: [{ id: channel, name: "general" }] }
              : {
                  servers: [{ id: guild, name: "Test server" }],
                  authorizationRequired: false,
                  expiresAt: Date.now() + 300000,
                },
          });
          return;
        }
        const response = await route.fetch({
          url: address + url.pathname + url.search,
          headers: await route.request().allHeaders(),
          maxRedirects: 0,
        });
        transportTrace.push({
          path: url.pathname,
          status: response.status(),
          cookieNames: (await context.cookies()).map((c) => c.name),
        });
        if (response.status() === 302) {
          const target = new URL(
            response.headers().location,
            a.host.publicOrigin,
          );
          assert.equal(target.origin, a.host.publicOrigin);
          // Playwright routes do not intercept later hops in an HTTP redirect
          // chain. Test-only navigation document starts a new intercepted
          // request; preserve actual API Set-Cookie headers. External DNS is
          // disabled so a harness regression cannot reach the real hostname.
          await route.fulfill({
            status: 200,
            headers: {
              "content-type": "text/html",
              "set-cookie": response.headers()["set-cookie"] || "",
              "content-security-policy":
                "default-src 'none'; script-src 'unsafe-inline'",
            },
            body:
              "<!doctype html><script>location.replace(" +
              JSON.stringify(target.href) +
              ")</script>",
          });
        } else await route.fulfill({ response });
        return;
      }
      if (
        url.origin === "https://discord.com" &&
        url.pathname === "/oauth2/authorize"
      ) {
        const code = url.searchParams.get("scope")?.includes("guilds")
          ? "synthetic-enrollment"
          : "synthetic-login";
        const target =
          a.host.publicOrigin +
          "/api/auth/callback?code=" +
          code +
          "&state=" +
          url.searchParams.get("state");
        await route.fulfill({
          status: 200,
          headers: {
            "content-type": "text/html",
            "content-security-policy":
              "default-src 'none'; script-src 'unsafe-inline'",
          },
          body:
            "<!doctype html><script>location.replace(" +
            JSON.stringify(target) +
            ")</script>",
        });
        return;
      }
      await route.abort();
    });
    try {
      await page.goto(a.host.publicOrigin);
      await page.getByRole("button", { name: "Continue with Discord" }).click();
      await expect(page.getByLabel("Bot name"))
        .toBeVisible({ timeout: 5000 })
        .catch(async (error) => {
          throw Error(
            (error as Error).message +
              "\n" +
              JSON.stringify({
                transportTrace,
                body: (await page.locator("body").innerText()).slice(0, 500),
              }),
          );
        });
      await page.getByLabel("Bot name").fill("Public enrollment UI");
      await page.getByRole("button", { name: "Meet your bot" }).click();
      await page.getByRole("button", { name: "Discord setup" }).click();
      await page
        .getByLabel("Discord server", { exact: true })
        .selectOption(guild);
      await page
        .getByLabel("Discord channel", { exact: true })
        .selectOption(channel);
      await page
        .getByRole("button", { name: "Connect Discord server" })
        .click();
      await expect(page.getByRole("status")).toContainText(
        "Connected to your Discord channel",
      );
      const bot = instance.store.list(allowance.owner)[0];
      assert.equal(bot.connector.channelId, channel);
      assert.equal(bot.connector.kind, "managed");
      assert(!JSON.stringify(bot).includes("synthetic-ui-access"));
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
      await instance.app.close();
      scratch.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
